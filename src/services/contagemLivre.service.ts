import ExcelJS from 'exceljs';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { empresaDaFilial, filialDoLocal, labelFilial, localVisivelPara } from '../lib/filiais';
import jwt from 'jsonwebtoken';

import { env } from '../lib/env';
import { registrarLog } from '../lib/logAcao';
import { conferirHash } from '../lib/senha';
import { nomePapel } from '../lib/papeis';
import { validarFotoContagem } from '../lib/fotoContagem';
import { obterFotoStream, removerFotoContagem, uploadFotoContagem } from '../lib/minio';
import { prisma } from '../lib/prisma';
import {
  buscarProdutosSankhya,
  chaveReserva,
  ehLocalDeQuarentena,
  getReservadosSankhya,
} from '../sankhya/client';
import { getCustosDaCopia, getLocalSankhya, getRetratoCopia, listarCopiasEstoque } from '../sankhya/copiaEstoque';
import { parsearLocalizacao } from '../sankhya/localizacao';
import { grupoDoLocal, GrupoLocal } from '../lib/gruposLocais';
import { resolverProdutoDoBipe } from './contagem.service';
import { criarNotificacao, notificarUsuario } from './notificacao.service';

// Contagem livre (01/10/2026).
//
// O gestor escolhe uma cópia de estoque do Sankhya e a equipe conta contra
// ela. Ninguém recebe lista: o colaborador bipa a etiqueta do local, bipa os
// produtos que acha ali, registra e finaliza o local. As travas (produto tem
// que estar no local; o mesmo produto no mesmo local só uma vez) e a foto são
// ligadas e desligadas pelo gestor, por contagem.
//
// A 2ª contagem nasce de um pedido do gestor e é feita por outra pessoa.

export class ErroContagemLivre extends Error {
  constructor(
    mensagem: string,
    readonly codigo = 'INVALIDO',
    readonly detalhes?: Record<string, unknown>
  ) {
    super(mensagem);
  }
}

// Conferido na TSIEMP em 01/10/2026. Só pra exibir: a regra usa o código.
const NOME_EMPRESA: Record<string, string> = {
  '1': 'Guanambi',
  '2': 'Lapa',
  '3': 'LEM',
  '4': 'Janaúba',
};

function nomeEmpresa(codigo: string): string {
  return NOME_EMPRESA[codigo] ?? `Empresa ${codigo}`;
}

// PREPARANDO parado há mais que isso é processo que morreu no meio (deploy,
// queda do servidor): a cópia nunca vai terminar sozinha.
const PREPARO_EXPIRA_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Dono do item e locais ignorados
// ---------------------------------------------------------------------------

// A identidade de um item contado: contagem|produto|local|empresa|número.
function chaveItem(contagemId: string, codigoProduto: string, localCodigo: string, empresaCodigo: string, numero: number) {
  return `${contagemId}|${codigoProduto}|${localCodigo}|${empresaCodigo}|${numero}`;
}

let cacheIgnorados: { em: number; codigos: Set<string> } | null = null;

// Os locais marcados como ignorados em Configurações. Lidos a cada abertura
// de local e a cada relatório; 15 s de cache bastam pra não martelar o banco.
export async function codigosIgnorados(): Promise<Set<string>> {
  if (cacheIgnorados && Date.now() - cacheIgnorados.em < 15_000) return cacheIgnorados.codigos;
  const linhas = await prisma.localIgnorado.findMany({ select: { localCodigo: true } });
  cacheIgnorados = { em: Date.now(), codigos: new Set(linhas.map((l) => l.localCodigo)) };
  return cacheIgnorados.codigos;
}

export function esquecerIgnorados() {
  cacheIgnorados = null;
}

// ---------------------------------------------------------------------------
// Datas da cópia
// ---------------------------------------------------------------------------

// DTCONTAGEM é relógio de parede, sem fuso (ver sankhya/copiaEstoque.ts).
// Guardado como se fosse UTC e lido de volta com os getters UTC.
function dataCopiaParaBanco(dataCopia: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(dataCopia)) {
    throw new ErroContagemLivre('Data da cópia inválida.');
  }
  return new Date(`${dataCopia}Z`);
}

function dataCopiaParaSankhya(data: Date): string {
  return data.toISOString().slice(0, 19);
}

const dois = (n: number) => String(n).padStart(2, '0');

export function rotuloCopia(data: Date): string {
  const dia = `${dois(data.getUTCDate())}/${dois(data.getUTCMonth() + 1)}/${data.getUTCFullYear()}`;
  const temHora = data.getUTCHours() !== 0 || data.getUTCMinutes() !== 0;
  return `Cópia Estoque Dia ${dia}${temHora ? ` às ${dois(data.getUTCHours())}:${dois(data.getUTCMinutes())}` : ''}`;
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface ContagemLivreDTO {
  id: string;
  nome: string;
  dataCopia: string;
  rotuloCopia: string;
  empresas: { codigo: string; nome: string }[];
  status: 'PREPARANDO' | 'ATIVA' | 'ENCERRADA' | 'ERRO';
  erro: string | null;
  fotoObrigatoria: boolean;
  travaLocal: boolean;
  travaDuplicada: boolean;
  incluirQuarentena: boolean;
  limiteDivergencia: number | null;
  travaFinalizar: boolean;
  criadaEm: string;
  encerradaEm: string | null;
}

export interface ResumoContagemLivre {
  itensNaCopia: number;
  locaisNaCopia: number;
  registros: number;
  locaisFinalizados: number;
  recontagensPendentes: number;
}

type LinhaContagem = Awaited<ReturnType<typeof prisma.contagemLivre.findUniqueOrThrow>>;

function statusEfetivo(c: LinhaContagem): ContagemLivreDTO['status'] {
  if (c.status === 'PREPARANDO' && Date.now() - c.criadaEm.getTime() > PREPARO_EXPIRA_MS) return 'ERRO';
  return c.status as ContagemLivreDTO['status'];
}

function montarContagem(c: LinhaContagem): ContagemLivreDTO {
  const status = statusEfetivo(c);
  return {
    id: c.id,
    nome: c.nome,
    dataCopia: dataCopiaParaSankhya(c.dataCopia),
    rotuloCopia: rotuloCopia(c.dataCopia),
    empresas: c.empresas.map((codigo) => ({ codigo, nome: nomeEmpresa(codigo) })),
    status,
    erro: status === 'ERRO' ? c.erro ?? 'A preparação foi interrompida. Tente de novo.' : null,
    fotoObrigatoria: c.fotoObrigatoria,
    travaLocal: c.travaLocal,
    travaDuplicada: c.travaDuplicada,
    incluirQuarentena: c.incluirQuarentena,
    limiteDivergencia: c.limiteDivergencia,
    travaFinalizar: c.travaFinalizar,
    criadaEm: c.criadaEm.toISOString(),
    encerradaEm: c.encerradaEm?.toISOString() ?? null,
  };
}

export interface RegistroLivreDTO {
  id: string;
  codigoProduto: string;
  descricao: string;
  unidade: string;
  localCodigo: string;
  local: string;
  quantidade: number;
  foraDoLocal: boolean;
  numeroContagem: number;
  registradoEm: string;
  // Passou do limite de divergência: só vale depois que o gestor autorizar.
  aguardandoAutorizacao: boolean;
  // Dá pra apagar enquanto o local não foi finalizado — é a correção de quem
  // digitou errado, já que a trava de duplicidade não deixa contar de novo.
  podeApagar: boolean;
}

type LinhaRegistro = Awaited<ReturnType<typeof prisma.contagemLivreRegistro.findUniqueOrThrow>>;

function montarRegistro(r: LinhaRegistro, sessaoAberta: boolean): RegistroLivreDTO {
  return {
    id: r.id,
    codigoProduto: r.codigoProduto,
    descricao: r.descricao,
    unidade: r.unidade,
    localCodigo: r.localCodigo,
    local: r.local,
    quantidade: r.quantidade,
    foraDoLocal: r.foraDoLocal,
    numeroContagem: r.numeroContagem,
    registradoEm: r.registradoEm.toISOString(),
    aguardandoAutorizacao: r.aguardandoAutorizacao,
    podeApagar: sessaoAberta,
  };
}

// ---------------------------------------------------------------------------
// Gestor: cópias, criação e configuração
// ---------------------------------------------------------------------------

export interface CopiaDisponivelDTO {
  dataCopia: string;
  rotulo: string;
  empresas: { codigo: string; nome: string; locais: number; linhas: number; emUso: boolean }[];
}

export async function listarCopiasDisponiveis(): Promise<CopiaDisponivelDTO[]> {
  const [copias, ocupadas] = await Promise.all([listarCopiasEstoque(45), empresasEmUso()]);

  const porData = new Map<string, CopiaDisponivelDTO>();
  for (const c of copias) {
    const atual =
      porData.get(c.dataCopia) ??
      { dataCopia: c.dataCopia, rotulo: rotuloCopia(dataCopiaParaBanco(c.dataCopia)), empresas: [] };
    atual.empresas.push({
      codigo: c.empresaCodigo,
      nome: nomeEmpresa(c.empresaCodigo),
      locais: c.locais,
      linhas: c.linhas,
      emUso: ocupadas.has(c.empresaCodigo),
    });
    porData.set(c.dataCopia, atual);
  }
  return [...porData.values()];
}

// Empresas presas numa contagem em andamento. PREPARANDO conta: duas cópias
// sendo preparadas pra mesma loja dariam dois celulares contando contra
// números diferentes.
async function empresasEmUso(ignorar?: string): Promise<Map<string, string>> {
  const ativas = await prisma.contagemLivre.findMany({
    where: { status: { in: ['PREPARANDO', 'ATIVA'] }, ...(ignorar ? { id: { not: ignorar } } : {}) },
  });
  const mapa = new Map<string, string>();
  for (const c of ativas) {
    if (statusEfetivo(c) === 'ERRO') continue;
    for (const e of c.empresas) mapa.set(e, c.nome);
  }
  return mapa;
}

export interface CriarContagemLivreInput {
  nome?: string;
  dataCopia: string;
  empresas: string[];
  fotoObrigatoria?: boolean;
  travaLocal?: boolean;
  travaDuplicada?: boolean;
  incluirQuarentena?: boolean;
  limiteDivergencia?: number | null;
  travaFinalizar?: boolean;
  usuarioId: string;
}

// Contagem nova já nasce pedindo autorização acima de 10% (#571).
const LIMITE_DIVERGENCIA_PADRAO = 10;

export async function criarContagemLivre(input: CriarContagemLivreInput): Promise<ContagemLivreDTO> {
  const dataCopia = dataCopiaParaBanco(input.dataCopia);
  const empresas = [...new Set(input.empresas.map((e) => String(e).trim()).filter(Boolean))];
  if (empresas.length === 0) throw new ErroContagemLivre('Escolha ao menos uma loja.');

  // A cópia tem que existir de verdade pra cada empresa escolhida.
  const copias = await listarCopiasEstoque(60);
  const daData = new Set(copias.filter((c) => c.dataCopia === input.dataCopia).map((c) => c.empresaCodigo));
  const semCopia = empresas.filter((e) => !daData.has(e));
  if (semCopia.length > 0) {
    throw new ErroContagemLivre(
      `Não há cópia de estoque nessa data para ${semCopia.map(nomeEmpresa).join(', ')}.`
    );
  }

  const ocupadas = await empresasEmUso();
  const conflito = empresas.find((e) => ocupadas.has(e));
  if (conflito) {
    throw new ErroContagemLivre(
      `${nomeEmpresa(conflito)} já está na contagem "${ocupadas.get(conflito)}". Encerre aquela antes de começar outra.`,
      'EMPRESA_OCUPADA'
    );
  }

  const nome = input.nome?.trim() || `Contagem ${rotuloCopia(dataCopia).replace('Cópia Estoque Dia ', '')}`;
  const criada = await prisma.contagemLivre.create({
    data: {
      nome,
      dataCopia,
      empresas,
      status: 'PREPARANDO',
      fotoObrigatoria: input.fotoObrigatoria ?? true,
      travaLocal: input.travaLocal ?? true,
      travaDuplicada: input.travaDuplicada ?? true,
      incluirQuarentena: input.incluirQuarentena ?? false,
      limiteDivergencia: input.limiteDivergencia === undefined ? LIMITE_DIVERGENCIA_PADRAO : input.limiteDivergencia,
      travaFinalizar: input.travaFinalizar ?? true,
      criadaPorId: input.usuarioId,
    },
  });

  // Copiar ~23 mil linhas do Sankhya leva perto de um minuto: segue por
  // baixo, e o painel acompanha pelo status.
  void prepararRetrato(criada.id);
  void registrarLog(input.usuarioId, 'CONTAGEM_CRIADA', `Criou a contagem "${nome}" com a ${rotuloCopia(dataCopia)} (${empresas.map(nomeEmpresa).join(', ')}).`, {
    contagemId: criada.id,
    fotoObrigatoria: criada.fotoObrigatoria,
    travaLocal: criada.travaLocal,
    travaDuplicada: criada.travaDuplicada,
    incluirQuarentena: criada.incluirQuarentena,
  });
  return montarContagem(criada);
}

// O retrato: cópia + reservas + custos, gravados uma vez.
export async function prepararRetrato(contagemId: string): Promise<void> {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!contagem) return;

  try {
    await prisma.contagemLivreEstoque.deleteMany({ where: { contagemId } });
    const dataCopia = dataCopiaParaSankhya(contagem.dataCopia);

    // Em sequência, não em paralelo: rajada de consultas é o que faz o
    // gateway do Sankhya responder "Não autorizado".
    const linhas = await getRetratoCopia(dataCopia, contagem.empresas, contagem.incluirQuarentena ? 'TODOS' : 'SEM');
    if (linhas.length === 0) throw new Error('A cópia escolhida não tem itens para essas lojas.');
    await gravarNoRetrato(contagemId, dataCopia, contagem.empresas, linhas);

    await prisma.contagemLivre.updateMany({
      where: { id: contagemId, status: { in: ['PREPARANDO', 'ERRO'] } },
      data: { status: 'ATIVA', erro: null },
    });
  } catch (erro) {
    await prisma.contagemLivreEstoque.deleteMany({ where: { contagemId } }).catch(() => undefined);
    await prisma.contagemLivre
      .updateMany({
        where: { id: contagemId, status: 'PREPARANDO' },
        data: { status: 'ERRO', erro: erro instanceof Error ? erro.message : 'Falha ao copiar do Sankhya.' },
      })
      .catch(() => undefined);
  }
}

async function gravarNoRetrato(
  contagemId: string,
  dataCopia: string,
  empresas: string[],
  linhas: Awaited<ReturnType<typeof getRetratoCopia>>
) {
  const custos = await getCustosDaCopia(dataCopia, empresas);
  const reservas = await getReservadosSankhya();
  const LOTE = 2000;
  for (let i = 0; i < linhas.length; i += LOTE) {
    await prisma.contagemLivreEstoque.createMany({
      data: linhas.slice(i, i + LOTE).map((l) => ({
        contagemId,
        empresaCodigo: l.empresaCodigo,
        codigoProduto: l.codigoProduto,
        descricao: l.descricao,
        unidade: l.unidade,
        localCodigo: l.localCodigo,
        local: l.local,
        quantidadeTotal: l.quantidadeTotal,
        quantidadeReservada: reservas.get(chaveReserva(l.codigoProduto, l.localCodigo, l.empresaCodigo)) ?? 0,
        custoSemIcms: custos.get(`${l.codigoProduto}|${l.empresaCodigo}`) ?? null,
      })),
      skipDuplicates: true,
    });
  }
}

// Ligar a quarentena numa contagem que nasceu sem ela: o retrato não tem os
// itens das áreas de quarentena, e sem eles o celular abriria o local e
// acusaria todo produto como "fora do local". Busca SÓ a quarentena daquela
// cópia e acrescenta. Uma vez acrescentados, ficam — desligar de novo só os
// esconde (ver quarentenaVisivel).
const completando = new Set<string>();
async function completarQuarentena(contagemId: string): Promise<void> {
  if (completando.has(contagemId)) return;
  completando.add(contagemId);
  try {
    const contagem = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
    if (!contagem || !contagem.incluirQuarentena) return;
    const ja = await prisma.contagemLivreEstoque.count({
      where: { contagemId, local: { contains: 'QUARENTENA', mode: 'insensitive' } },
    });
    if (ja > 0) return;
    const dataCopia = dataCopiaParaSankhya(contagem.dataCopia);
    const linhas = await getRetratoCopia(dataCopia, contagem.empresas, 'SO');
    if (linhas.length > 0) await gravarNoRetrato(contagemId, dataCopia, contagem.empresas, linhas);
    esquecerRelatorio(contagemId);
  } catch (erro) {
    console.warn('[contagem-livre] não completou a quarentena', contagemId, erro instanceof Error ? erro.message : erro);
  } finally {
    completando.delete(contagemId);
  }
}

// Um item do retrato vale pra contagem? Quarentena só quando a contagem a inclui.
function quarentenaVisivel(contagem: { incluirQuarentena: boolean }, local: string): boolean {
  return contagem.incluirQuarentena || !ehLocalDeQuarentena(local);
}

export async function tentarPrepararDeNovo(contagemId: string): Promise<ContagemLivreDTO> {
  const c = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!c) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  if (statusEfetivo(c) !== 'ERRO') throw new ErroContagemLivre('Essa contagem não está com erro.');

  const ocupadas = await empresasEmUso(c.id);
  const conflito = c.empresas.find((e) => ocupadas.has(e));
  if (conflito) {
    throw new ErroContagemLivre(`${nomeEmpresa(conflito)} já está na contagem "${ocupadas.get(conflito)}".`, 'EMPRESA_OCUPADA');
  }

  const reiniciada = await prisma.contagemLivre.update({
    where: { id: c.id },
    data: { status: 'PREPARANDO', erro: null, criadaEm: new Date() },
  });
  void prepararRetrato(c.id);
  return montarContagem(reiniciada);
}

export async function listarContagensLivres(): Promise<(ContagemLivreDTO & { resumo: ResumoContagemLivre })[]> {
  const contagens = await prisma.contagemLivre.findMany({ orderBy: { criadaEm: 'desc' }, take: 50 });
  if (contagens.length === 0) return [];
  const ids = contagens.map((c) => c.id);

  const [itens, locais, registros, finalizados, recontagens] = await Promise.all([
    prisma.contagemLivreEstoque.groupBy({ by: ['contagemId'], where: { contagemId: { in: ids } }, _count: { _all: true } }),
    prisma.contagemLivreEstoque.groupBy({ by: ['contagemId', 'localCodigo'], where: { contagemId: { in: ids } } }),
    prisma.contagemLivreRegistro.groupBy({ by: ['contagemId'], where: { contagemId: { in: ids } }, _count: { _all: true } }),
    prisma.contagemLivreSessao.groupBy({
      by: ['contagemId', 'localCodigo'],
      where: { contagemId: { in: ids }, numeroContagem: 1, finalizadaEm: { not: null } },
    }),
    prisma.contagemLivreRecontagem.groupBy({
      by: ['contagemId'],
      where: { contagemId: { in: ids }, concluidaEm: null },
      _count: { _all: true },
    }),
  ]);

  const conta = <T extends { contagemId: string }>(lista: T[], id: string) => lista.filter((l) => l.contagemId === id).length;
  const total = (lista: { contagemId: string; _count: { _all: number } }[], id: string) =>
    lista.find((l) => l.contagemId === id)?._count._all ?? 0;

  return contagens.map((c) => ({
    ...montarContagem(c),
    resumo: {
      itensNaCopia: total(itens, c.id),
      locaisNaCopia: conta(locais, c.id),
      registros: total(registros, c.id),
      locaisFinalizados: conta(finalizados, c.id),
      recontagensPendentes: total(recontagens, c.id),
    },
  }));
}

// O rótulo que o painel mostra em toda página: a(s) cópia(s) em uso agora.
export async function copiasEmUso(): Promise<{ id: string; nome: string; rotuloCopia: string; empresas: string[] }[]> {
  const ativas = await prisma.contagemLivre.findMany({ where: { status: 'ATIVA' }, orderBy: { criadaEm: 'desc' } });
  return ativas.map((c) => ({
    id: c.id,
    nome: c.nome,
    rotuloCopia: rotuloCopia(c.dataCopia),
    empresas: c.empresas.map(nomeEmpresa),
  }));
}

const NOME_CONFIG = {
  fotoObrigatoria: 'a foto obrigatória',
  travaLocal: 'a trava de local',
  travaDuplicada: 'a trava de duplicidade',
  incluirQuarentena: 'a contagem da área de quarentena',
  travaFinalizar: 'a trava de finalizar local',
} as const;

export async function atualizarContagemLivre(
  contagemId: string,
  dados: { nome?: string; fotoObrigatoria?: boolean; travaLocal?: boolean; travaDuplicada?: boolean; incluirQuarentena?: boolean; limiteDivergencia?: number | null; travaFinalizar?: boolean },
  usuarioId: string
): Promise<ContagemLivreDTO> {
  const c = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!c) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  if (c.status === 'ENCERRADA') throw new ErroContagemLivre('Essa contagem já foi encerrada.');
  const nome = dados.nome?.trim();
  const atualizada = await prisma.contagemLivre.update({
    where: { id: contagemId },
    data: {
      ...(nome ? { nome } : {}),
      ...(dados.fotoObrigatoria !== undefined ? { fotoObrigatoria: dados.fotoObrigatoria } : {}),
      ...(dados.travaLocal !== undefined ? { travaLocal: dados.travaLocal } : {}),
      ...(dados.travaDuplicada !== undefined ? { travaDuplicada: dados.travaDuplicada } : {}),
      ...(dados.incluirQuarentena !== undefined ? { incluirQuarentena: dados.incluirQuarentena } : {}),
      ...(dados.limiteDivergencia !== undefined ? { limiteDivergencia: dados.limiteDivergencia } : {}),
      ...(dados.travaFinalizar !== undefined ? { travaFinalizar: dados.travaFinalizar } : {}),
    },
  });
  if (dados.incluirQuarentena !== undefined && dados.incluirQuarentena !== c.incluirQuarentena) {
    esquecerRelatorio(contagemId);
    if (dados.incluirQuarentena && atualizada.status === 'ATIVA') void completarQuarentena(contagemId);
  }
  // Uma linha por mudança: "desligou a trava de local" é o que se procura no log.
  for (const campo of Object.keys(NOME_CONFIG) as (keyof typeof NOME_CONFIG)[]) {
    if (dados[campo] !== undefined && dados[campo] !== c[campo]) {
      void registrarLog(usuarioId, 'CONTAGEM_CONFIGURADA', `${dados[campo] ? 'Ligou' : 'Desligou'} ${NOME_CONFIG[campo]} em "${atualizada.nome}".`, {
        contagemId,
        campo,
        valor: dados[campo],
      });
    }
  }
  if (dados.limiteDivergencia !== undefined && dados.limiteDivergencia !== c.limiteDivergencia) {
    void registrarLog(
      usuarioId,
      'CONTAGEM_CONFIGURADA',
      dados.limiteDivergencia === null
        ? `Desligou a autorização de divergência em "${atualizada.nome}".`
        : `Definiu em ${dados.limiteDivergencia}% o limite de divergência de "${atualizada.nome}".`,
      { contagemId, campo: 'limiteDivergencia', valor: dados.limiteDivergencia }
    );
  }
  if (nome && nome !== c.nome) {
    void registrarLog(usuarioId, 'CONTAGEM_CONFIGURADA', `Renomeou "${c.nome}" para "${nome}".`, { contagemId });
  }
  return montarContagem(atualizada);
}

export async function encerrarContagemLivre(contagemId: string, usuarioId: string): Promise<ContagemLivreDTO> {
  const c = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!c) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  if (c.status === 'ENCERRADA') return montarContagem(c);
  const aguardando = await prisma.contagemLivreRegistro.count({ where: { contagemId, aguardandoAutorizacao: true } });
  if (aguardando > 0) {
    throw new ErroContagemLivre(`${aguardando} ${aguardando === 1 ? 'contagem aguarda' : 'contagens aguardam'} autorização de divergência. Decida antes de encerrar: o que está aguardando não entra no relatório.`);
  }
  const agora = new Date();
  // Local aberto em celular de alguém fecha junto: a contagem acabou.
  await prisma.contagemLivreSessao.updateMany({
    where: { contagemId, finalizadaEm: null },
    data: { finalizadaEm: agora },
  });
  const encerrada = await prisma.contagemLivre.update({
    where: { id: contagemId },
    data: { status: 'ENCERRADA', encerradaEm: agora },
  });
  esquecerRelatorio(contagemId);
  void registrarLog(usuarioId, 'CONTAGEM_ENCERRADA', `Encerrou a contagem "${c.nome}".`, { contagemId });
  return montarContagem(encerrada);
}

// Reabrir (chamado #568): a contagem volta a ser ativa exatamente como
// estava. Registros, locais finalizados e recontagens não mudam; para
// fechar de novo, é o mesmo Encerrar.
export async function reabrirContagemLivre(contagemId: string, usuarioId: string): Promise<ContagemLivreDTO> {
  const c = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!c) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  if (c.status === 'ATIVA') return montarContagem(c);
  if (c.status !== 'ENCERRADA') throw new ErroContagemLivre('Só uma contagem encerrada pode ser reaberta.');
  // Uma empresa, uma contagem ativa: é assim que o celular sabe onde contar.
  const ocupadas = await empresasEmUso(c.id);
  const conflito = c.empresas.find((e) => ocupadas.has(e));
  if (conflito) {
    throw new ErroContagemLivre(`${nomeEmpresa(conflito)} já está na contagem "${ocupadas.get(conflito)}". Encerre aquela antes de reabrir esta.`, 'EMPRESA_OCUPADA');
  }
  const reaberta = await prisma.contagemLivre.update({
    where: { id: contagemId },
    data: { status: 'ATIVA', encerradaEm: null },
  });
  esquecerRelatorio(contagemId);
  void registrarLog(usuarioId, 'CONTAGEM_REABERTA', `Reabriu a contagem "${c.nome}".`, { contagemId });
  return montarContagem(reaberta);
}

// Excluir apaga a contagem e TUDO dela: retrato, locais, registros, fotos e
// recontagens. Com registros dentro só passa com `forcar` — o painel pede
// confirmação digitada. O que foi pra quarentena fica no relatório de
// quarentena (o vínculo vira nulo, o registro não some).
export async function excluirContagemLivre(contagemId: string, usuarioId: string, forcar = false): Promise<void> {
  const c = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!c) return;
  const registros = await prisma.contagemLivreRegistro.findMany({ where: { contagemId }, select: { fotoChave: true } });
  if (registros.length > 0 && !forcar) {
    throw new ErroContagemLivre(`Essa contagem tem ${registros.length} itens contados. Confirme a exclusão com os dados.`, 'TEM_REGISTROS');
  }
  await prisma.contagemLivre.delete({ where: { id: contagemId } });
  esquecerRelatorio(contagemId);
  for (const r of registros) {
    if (r.fotoChave) await removerFotoContagem(r.fotoChave).catch(() => undefined);
  }
  void registrarLog(usuarioId, 'CONTAGEM_EXCLUIDA', `Excluiu a contagem "${c.nome}" (${rotuloCopia(c.dataCopia)})${registros.length ? ` com ${registros.length} registros` : ''}.`, {
    contagemId,
    registros: registros.length,
  });
}

// ---------------------------------------------------------------------------
// Colaborador
// ---------------------------------------------------------------------------

async function usuarioAtivo(usuarioId: string) {
  const usuario = await prisma.usuario.findUnique({
    where: { id: usuarioId },
    select: { id: true, nome: true, filial: true, ativo: true, role: true },
  });
  if (!usuario?.ativo) throw new ErroContagemLivre('Usuário não autorizado.', 'NAO_AUTORIZADO');
  return usuario;
}

type Usuario = Awaited<ReturnType<typeof usuarioAtivo>>;

// As contagens que valem pra loja de quem pergunta. Sem loja (gestor, matriz)
// = todas as ativas.
async function contagensVisiveis(usuario: Usuario) {
  const ativas = await prisma.contagemLivre.findMany({ where: { status: 'ATIVA' }, orderBy: { criadaEm: 'desc' } });
  const empresa = empresaDaFilial(usuario.filial);
  return empresa ? ativas.filter((c) => c.empresas.includes(empresa)) : ativas;
}

async function contagemAtivaVisivel(usuario: Usuario, contagemId: string) {
  const contagem = (await contagensVisiveis(usuario)).find((c) => c.id === contagemId);
  if (!contagem) {
    throw new ErroContagemLivre('Essa contagem não está mais ativa. Atualize a tela.', 'CONTAGEM_INATIVA');
  }
  return contagem;
}

export interface SessaoLivreDTO {
  id: string;
  contagemId: string;
  rotuloCopia: string;
  localCodigo: string;
  local: string;
  numeroContagem: number;
  iniciadaEm: string;
  fotoObrigatoria: boolean;
  travaLocal: boolean;
  travaDuplicada: boolean;
  // 1ª contagem: só quantos produtos ESTA pessoa registrou aqui, e `total`
  // nulo. Quantos a cópia espera no local nunca vai pro celular (chamado
  // #324): "0 de 99" contava ao contador o que procurar, e quebrava a
  // contagem cega. Recontagem: X de N da lista que o gestor pediu, que o
  // contador já vê de propósito.
  progresso: { contados: number; total: number | null };
  meusRegistros: RegistroLivreDTO[];
  // Só na recontagem: QUAIS produtos o gestor pediu pra recontar ali. Quem
  // reconta precisa saber o que procurar; continua sem ver número nenhum.
  recontar: { codigoProduto: string; descricao: string; unidade: string; feito: boolean }[] | null;
}

type LinhaSessao = Awaited<ReturnType<typeof prisma.contagemLivreSessao.findUniqueOrThrow>>;

async function montarSessao(sessao: LinhaSessao, contagem: LinhaContagem, usuario: Usuario): Promise<SessaoLivreDTO> {
  const meus = await prisma.contagemLivreRegistro.findMany({
    where: { sessaoId: sessao.id, usuarioId: usuario.id },
    orderBy: { registradoEm: 'desc' },
  });
  const aberta = sessao.finalizadaEm === null;

  let progresso: SessaoLivreDTO['progresso'];
  let recontar: SessaoLivreDTO['recontar'] = null;

  if (sessao.numeroContagem >= 2) {
    const itens = await recontagensDoLocalPara(contagem.id, sessao.localCodigo, usuario, true, sessao.numeroContagem);
    recontar = itens.map((r) => ({
      codigoProduto: r.codigoProduto,
      descricao: r.descricao,
      unidade: r.unidade,
      feito: r.concluidaEm !== null,
    }));
    progresso = { contados: recontar.filter((r) => r.feito).length, total: recontar.length };
  } else {
    // Contar só o que está na cópia também entregava se o produto bipado era
    // esperado ali: conta tudo o que a pessoa registrou no local.
    progresso = { contados: new Set(meus.map((r) => r.codigoProduto)).size, total: null };
  }

  return {
    id: sessao.id,
    contagemId: contagem.id,
    rotuloCopia: rotuloCopia(contagem.dataCopia),
    localCodigo: sessao.localCodigo,
    local: sessao.local,
    numeroContagem: sessao.numeroContagem,
    iniciadaEm: sessao.iniciadaEm.toISOString(),
    fotoObrigatoria: contagem.fotoObrigatoria,
    travaLocal: contagem.travaLocal,
    travaDuplicada: contagem.travaDuplicada,
    progresso,
    meusRegistros: meus.map((r) => montarRegistro(r, aberta)),
    recontar,
  };
}

// Recontagens que ESTA pessoa pode fazer num local: pedidas pra ela ou pra
// qualquer um, e nunca de item que ela mesma contou na 1ª.
async function recontagensDoLocalPara(
  contagemId: string,
  localCodigo: string,
  usuario: Usuario,
  incluirConcluidas: boolean,
  numero?: number
) {
  const pedidas = await prisma.contagemLivreRecontagem.findMany({
    where: {
      contagemId,
      localCodigo,
      ...(numero ? { numero } : {}),
      ...(incluirConcluidas ? {} : { concluidaEm: null }),
      OR: [{ atribuidaParaId: null }, { atribuidaParaId: usuario.id }],
    },
    orderBy: { descricao: 'asc' },
  });
  if (pedidas.length === 0) return [];
  // Quem já contou o item numa contagem anterior não recebe a seguinte.
  const meus = await prisma.contagemLivreRegistro.findMany({
    where: { contagemId, localCodigo, usuarioId: usuario.id },
    select: { codigoProduto: true, empresaCodigo: true, numeroContagem: true },
  });
  return pedidas.filter((p) => !meus.some((r) => r.codigoProduto === p.codigoProduto && r.empresaCodigo === p.empresaCodigo && r.numeroContagem < p.numero));
}

export interface EstadoColaboradorDTO {
  contagens: {
    id: string;
    nome: string;
    rotuloCopia: string;
    fotoObrigatoria: boolean;
    travaLocal: boolean;
    travaDuplicada: boolean;
  }[];
  sessao: SessaoLivreDTO | null;
  recontagens: { contagemId: string; localCodigo: string; local: string; itens: number }[];
  // Último local que a pessoa finalizou: depois de sair (inatividade, troca de
  // aparelho) ela sabe onde parou. Chamado #302.
  ultimoLocal: { contagemId: string; local: string; numeroContagem: number; finalizadoEm: string; registros: number } | null;
}

export async function estadoDoColaborador(usuarioId: string): Promise<EstadoColaboradorDTO> {
  const usuario = await usuarioAtivo(usuarioId);
  const contagens = await contagensVisiveis(usuario);
  const ids = contagens.map((c) => c.id);

  const aberta = ids.length
    ? await prisma.contagemLivreSessao.findFirst({
        where: { usuarioId: usuario.id, finalizadaEm: null, contagemId: { in: ids } },
        orderBy: { iniciadaEm: 'desc' },
      })
    : null;

  const pedidas = ids.length
    ? await prisma.contagemLivreRecontagem.findMany({
        where: {
          contagemId: { in: ids },
          concluidaEm: null,
          OR: [{ atribuidaParaId: null }, { atribuidaParaId: usuario.id }],
        },
      })
    : [];
  const minhasAnteriores = pedidas.length
    ? await prisma.contagemLivreRegistro.findMany({
        where: { contagemId: { in: ids }, usuarioId: usuario.id },
        select: { contagemId: true, codigoProduto: true, localCodigo: true, empresaCodigo: true, numeroContagem: true },
      })
    : [];
  const primeiraMinha = new Map<string, number>();
  for (const r of minhasAnteriores) {
    const k = `${r.contagemId}|${r.codigoProduto}|${r.localCodigo}|${r.empresaCodigo}`;
    primeiraMinha.set(k, Math.min(primeiraMinha.get(k) ?? r.numeroContagem, r.numeroContagem));
  }

  const porLocal = new Map<string, EstadoColaboradorDTO['recontagens'][number]>();
  for (const p of pedidas) {
    if (!localVisivelPara(p.localCodigo, usuario.filial)) continue;
    if ((primeiraMinha.get(`${p.contagemId}|${p.codigoProduto}|${p.localCodigo}|${p.empresaCodigo}`) ?? p.numero) < p.numero) continue;
    const chave = `${p.contagemId}|${p.localCodigo}`;
    const atual = porLocal.get(chave) ?? { contagemId: p.contagemId, localCodigo: p.localCodigo, local: p.local, itens: 0 };
    atual.itens += 1;
    porLocal.set(chave, atual);
  }

  const contagemDaSessao = aberta ? contagens.find((c) => c.id === aberta.contagemId)! : null;

  const ultima = ids.length
    ? await prisma.contagemLivreSessao.findFirst({
        where: { usuarioId: usuario.id, finalizadaEm: { not: null }, contagemId: { in: ids } },
        orderBy: { finalizadaEm: 'desc' },
        include: { _count: { select: { registros: { where: { zeradoPor: null } } } } },
      })
    : null;

  return {
    contagens: contagens.map((c) => ({
      id: c.id,
      nome: c.nome,
      rotuloCopia: rotuloCopia(c.dataCopia),
      fotoObrigatoria: c.fotoObrigatoria,
      travaLocal: c.travaLocal,
      travaDuplicada: c.travaDuplicada,
    })),
    sessao: aberta && contagemDaSessao ? await montarSessao(aberta, contagemDaSessao, usuario) : null,
    recontagens: [...porLocal.values()].sort((a, b) => a.local.localeCompare(b.local, 'pt-BR', { numeric: true })),
    ultimoLocal: ultima?.finalizadaEm
      ? {
          contagemId: ultima.contagemId,
          local: ultima.local,
          numeroContagem: ultima.numeroContagem,
          finalizadoEm: ultima.finalizadaEm.toISOString(),
          registros: ultima._count.registros,
        }
      : null,
  };
}

export async function getSessao(usuarioId: string, sessaoId: string): Promise<SessaoLivreDTO> {
  const usuario = await usuarioAtivo(usuarioId);
  const sessao = await prisma.contagemLivreSessao.findUnique({ where: { id: sessaoId } });
  if (!sessao || sessao.usuarioId !== usuario.id) throw new ErroContagemLivre('Local não encontrado.', 'NAO_ENCONTRADA');
  const contagem = await prisma.contagemLivre.findUniqueOrThrow({ where: { id: sessao.contagemId } });
  return montarSessao(sessao, contagem, usuario);
}

export async function abrirLocal(input: {
  usuarioId: string;
  contagemId: string;
  codigoLocal: string;
  numeroContagem?: number;
  finalizarAberta?: boolean;
}): Promise<SessaoLivreDTO> {
  const usuario = await usuarioAtivo(input.usuarioId);
  const contagem = await contagemAtivaVisivel(usuario, input.contagemId);
  const codigo = input.codigoLocal.trim();

  if (!/^\d{1,12}$/.test(codigo)) {
    throw new ErroContagemLivre('Isso não é uma etiqueta de local. Bipe a etiqueta da prateleira.', 'NAO_E_LOCAL');
  }
  if (!localVisivelPara(codigo, usuario.filial)) {
    throw new ErroContagemLivre(`Esse local não é da loja ${labelFilial(usuario.filial)}.`, 'OUTRA_LOJA');
  }
  if ((await codigosIgnorados()).has(codigo)) {
    throw new ErroContagemLivre('Esse local está marcado como ignorado nas contagens. Fale com o gestor se ele voltou a ser usado.', 'LOCAL_IGNORADO');
  }

  const naCopia = await prisma.contagemLivreEstoque.findMany({
    where: { contagemId: contagem.id, localCodigo: codigo },
    select: { empresaCodigo: true, local: true },
  });

  let nomeLocal: string;
  let empresa: string | null;
  if (naCopia.length > 0) {
    nomeLocal = naCopia[0].local;
    const contagemPorEmpresa = new Map<string, number>();
    for (const n of naCopia) contagemPorEmpresa.set(n.empresaCodigo, (contagemPorEmpresa.get(n.empresaCodigo) ?? 0) + 1);
    empresa = [...contagemPorEmpresa.entries()].sort((a, b) => b[1] - a[1])[0][0];
  } else {
    // Prateleira sem saldo nenhum na cópia: pode ser local vazio no ERP, ou
    // nem ser etiqueta de local. Só o cadastro de locais distingue.
    let doSankhya;
    try {
      doSankhya = await getLocalSankhya(codigo);
    } catch {
      throw new ErroContagemLivre('Não consegui confirmar esse local no Sankhya agora. Tente de novo.', 'SANKHYA');
    }
    if (!doSankhya) {
      throw new ErroContagemLivre('Etiqueta não reconhecida. Bipe a etiqueta da prateleira.', 'NAO_E_LOCAL');
    }
    nomeLocal = doSankhya.local;
    empresa = empresaDaFilial(filialDoLocal(codigo));
  }

  if (ehLocalDeQuarentena(nomeLocal) && !contagem.incluirQuarentena) {
    throw new ErroContagemLivre(
      `${nomeLocal} é área de quarentena, e esta contagem não inclui a quarentena. O gestor libera no painel, em Contagem → "Contar área de quarentena".`,
      'QUARENTENA'
    );
  }
  if (empresa && !contagem.empresas.includes(empresa)) {
    throw new ErroContagemLivre(`${nomeLocal} é de ${nomeEmpresa(empresa)}, que não está nesta contagem.`, 'OUTRA_LOJA');
  }
  // O celular só pede "recontagem": qual delas é o servidor quem sabe. Com 2ª e
  // 3ª pendentes no mesmo local, vai primeiro a 2ª.
  let numero = 1;
  if ((input.numeroContagem ?? 1) >= 2) {
    const pedidas = await recontagensDoLocalPara(contagem.id, codigo, usuario, false);
    if (pedidas.length === 0) throw new ErroContagemLivre('Não há recontagem pedida pra você neste local.', 'SEM_RECONTAGEM');
    numero = Math.min(...pedidas.map((p) => p.numero));
  }

  // Um local aberto por vez. É o "Finalizar" que fecha o local, e é por ele
  // que o relatório sabe quais locais foram varridos de verdade.
  const aberta = await prisma.contagemLivreSessao.findFirst({ where: { usuarioId: usuario.id, finalizadaEm: null } });
  if (aberta && aberta.contagemId === contagem.id && aberta.localCodigo === codigo && aberta.numeroContagem === numero) {
    return montarSessao(aberta, contagem, usuario);
  }

  // Um local, uma pessoa (pedido de 17/10): quem bipa um local aberto por
  // outro fica sabendo quem está lá, e a tentativa vai pro log.
  await barrarSeOcupado(usuario, contagem, codigo, nomeLocal);

  // Antes de finalizar o local que a pessoa tem aberto: barrada aqui, ela
  // continua onde estava.
  const autorizacao = numero === 1 ? await autorizacaoParaReabrir(usuario, contagem, codigo, nomeLocal) : null;

  if (aberta) {
    if (!input.finalizarAberta) {
      throw new ErroContagemLivre(`Você ainda está em ${aberta.local}. Finalize esse local antes de abrir outro.`, 'SESSAO_ABERTA', {
        sessaoId: aberta.id,
        local: aberta.local,
      });
    }
    // Bipar outro local não pula a trava de finalizar.
    if (await precisaDoGestorParaFinalizar(aberta, contagem)) {
      throw new ErroContagemLivre(`${aberta.local} ainda tem itens sem contagem. Volte para ele e finalize com a liberação do gestor.`, 'ITENS_FALTANDO');
    }
    await prisma.contagemLivreSessao.update({ where: { id: aberta.id }, data: { finalizadaEm: new Date() } });
  }

  const sessao = await prisma.contagemLivreSessao.create({
    data: {
      contagemId: contagem.id,
      localCodigo: codigo,
      local: nomeLocal,
      empresaCodigo: empresa,
      numeroContagem: numero,
      usuarioId: usuario.id,
    },
  });
  // Dois bipes no mesmo instante passam juntos pela conferência acima. Quem
  // abriu primeiro fica; o outro desfaz e recebe o mesmo aviso.
  const primeiraAberta = await prisma.contagemLivreSessao.findFirst({
    where: { contagemId: contagem.id, localCodigo: codigo, finalizadaEm: null },
    orderBy: [{ iniciadaEm: 'asc' }, { id: 'asc' }],
  });
  if (primeiraAberta && primeiraAberta.id !== sessao.id && primeiraAberta.usuarioId !== usuario.id) {
    await prisma.contagemLivreSessao.delete({ where: { id: sessao.id } });
    await barrarSeOcupado(usuario, contagem, codigo, nomeLocal);
  }

  if (autorizacao) {
    await prisma.contagemLivreReabertura.update({ where: { id: autorizacao.id }, data: { status: 'USADA', usadaEm: new Date(), sessaoId: sessao.id } });
    // Reabriu para contar: o que entrou como 0 sem ninguém contar volta a faltar.
    const zerados = await prisma.contagemLivreRegistro.findMany({ where: { contagemId: contagem.id, localCodigo: codigo, zeradoPor: { not: null } } });
    for (const z of zerados) await removerRegistro(z);
    void registrarLog(usuario.id, 'LOCAL_REABERTO', `Reabriu ${nomeLocal} em "${contagem.nome}", autorizado por ${autorizacao.decididaPor?.nome ?? '—'}: ${autorizacao.motivo ?? ''}`, {
      contagemId: contagem.id,
      localCodigo: codigo,
      reaberturaId: autorizacao.id,
    });
  } else {
    void registrarLog(usuario.id, 'LOCAL_ABERTO', `Abriu ${nomeLocal}${numero === 3 ? ' para a 3ª contagem' : numero === 2 ? ' para recontagem' : ''} em "${contagem.nome}".`, { contagemId: contagem.id, localCodigo: codigo });
  }
  return montarSessao(sessao, contagem, usuario);
}

async function barrarSeOcupado(usuario: Usuario, contagem: { id: string; nome: string }, codigo: string, nomeLocal: string) {
  const ocupada = await prisma.contagemLivreSessao.findFirst({
    where: { contagemId: contagem.id, localCodigo: codigo, finalizadaEm: null, usuarioId: { not: usuario.id } },
    orderBy: { iniciadaEm: 'asc' },
    include: { usuario: { select: { nome: true } } },
  });
  if (!ocupada) return;
  void registrarLog(usuario.id, 'LOCAL_OCUPADO', `Tentou abrir ${nomeLocal} em "${contagem.nome}", aberto por ${ocupada.usuario.nome} desde ${quando(ocupada.iniciadaEm)}.`, {
    contagemId: contagem.id,
    localCodigo: codigo,
    sessaoId: ocupada.id,
  });
  throw new ErroContagemLivre(
    `${nomeLocal} está aberto por ${ocupada.usuario.nome} desde ${quando(ocupada.iniciadaEm)}. Só uma pessoa conta cada local: espere ele finalizar ou peça ao gestor para liberar.`,
    'LOCAL_OCUPADO',
    { usuario: ocupada.usuario.nome }
  );
}

// Locais abertos agora, pro gestor ver quem está onde e liberar o que ficou
// preso (celular sem bateria, pessoa que foi embora sem finalizar).
export async function locaisAbertos(): Promise<{ sessaoId: string; contagemId: string; contagem: string; localCodigo: string; local: string; usuario: string; numeroContagem: number; iniciadaEm: string; registros: number; ultimoRegistro: string | null }[]> {
  const abertas = await prisma.contagemLivreSessao.findMany({
    where: { finalizadaEm: null, contagem: { status: 'ATIVA' } },
    include: {
      usuario: { select: { nome: true } },
      contagem: { select: { nome: true } },
      registros: { select: { registradoEm: true }, orderBy: { registradoEm: 'desc' }, take: 1 },
      _count: { select: { registros: true } },
    },
    orderBy: { iniciadaEm: 'asc' },
  });
  return abertas.map((a) => ({
    sessaoId: a.id,
    contagemId: a.contagemId,
    contagem: a.contagem.nome,
    localCodigo: a.localCodigo,
    local: a.local,
    usuario: a.usuario.nome,
    numeroContagem: a.numeroContagem,
    iniciadaEm: a.iniciadaEm.toISOString(),
    registros: a._count.registros,
    ultimoRegistro: a.registros[0]?.registradoEm.toISOString() ?? null,
  }));
}

// O gestor finaliza o local de outra pessoa. O que ela contou fica; o
// local passa a "finalizado" (reabrir pede autorização, como sempre).
export async function liberarLocal(gestorId: string, sessaoId: string) {
  const gestor = await prisma.usuario.findUniqueOrThrow({ where: { id: gestorId } });
  const sessao = await prisma.contagemLivreSessao.findUnique({ where: { id: sessaoId }, include: { usuario: { select: { nome: true } }, contagem: { select: { nome: true } } } });
  if (!sessao) throw new ErroContagemLivre('Local não encontrado.', 'NAO_ENCONTRADA');
  if (sessao.finalizadaEm) return;
  await prisma.contagemLivreSessao.update({ where: { id: sessao.id }, data: { finalizadaEm: new Date() } });
  esquecerRelatorio(sessao.contagemId);
  void registrarLog(gestor.id, 'LOCAL_LIBERADO', `Finalizou ${sessao.local} de ${sessao.usuario.nome} em "${sessao.contagem.nome}" (${nomePapel(gestor.role)}).`, {
    contagemId: sessao.contagemId,
    localCodigo: sessao.localCodigo,
    sessaoId: sessao.id,
  });
  void notificarUsuario('LOCAL_LIBERADO', `sessao:${sessao.id}`, 'Local finalizado pelo gestor', `${gestor.nome} finalizou ${sessao.local}. O que você contou lá continua salvo.`, sessao.usuarioId).catch(() => {});
}

// ---- Fora do local com a senha do gestor -----------------------------------
//
// Com a trava de local ligada, produto que a cópia não tem no local só é
// registrado se um gestor (ou administrador) digitar login e senha no
// celular de quem conta. A liberação vale 15 minutos, pra aquele local e
// aquele produto, e fica no registro e no log.

const VALIDADE_LIBERACAO = '15m';

export async function autorizarForaDoLocal(input: { usuarioId: string; sessaoId: string; codigoProduto: string; login: string; senha: string }) {
  const usuario = await usuarioAtivo(input.usuarioId);
  const { sessao, contagem } = await sessaoAbertaDe(usuario, input.sessaoId);
  const gestor = await prisma.usuario.findUnique({ where: { login: input.login.trim() } });
  const valido = gestor && gestor.ativo && (await conferirHash(input.senha, gestor.senhaHash));
  if (!gestor || !valido || (gestor.role !== 'ADMIN' && gestor.role !== 'GESTOR')) {
    void registrarLog(usuario.id, 'FORA_DO_LOCAL_RECUSADO', `Liberação de produto fora do local recusada em ${sessao.local} (login "${input.login.trim()}").`, {
      contagemId: contagem.id,
      localCodigo: sessao.localCodigo,
      codigoProduto: input.codigoProduto,
    });
    throw new ErroContagemLivre(
      !gestor || !valido ? 'Login ou senha do gestor não conferem.' : 'Esse login não pode liberar: precisa ser gestor ou administrador.',
      'LIBERACAO_RECUSADA'
    );
  }
  void registrarLog(gestor.id, 'FORA_DO_LOCAL_AUTORIZADO', `Liberou ${usuario.nome} a registrar o produto ${input.codigoProduto} fora do local em ${sessao.local} (${nomePapel(gestor.role)}).`, {
    contagemId: contagem.id,
    localCodigo: sessao.localCodigo,
    codigoProduto: input.codigoProduto,
    contadorId: usuario.id,
  });
  const liberacao = jwt.sign(
    { tipo: 'fora-do-local', sessaoId: sessao.id, codigoProduto: input.codigoProduto, gestorId: gestor.id, gestor: gestor.nome },
    env.jwtSecret,
    { expiresIn: VALIDADE_LIBERACAO }
  );
  return { liberacao, gestor: gestor.nome };
}

function lerLiberacao(token: string | undefined, sessaoId: string, codigoProduto: string): string | null {
  if (!token) return null;
  try {
    const p = jwt.verify(token, env.jwtSecret) as { tipo?: string; sessaoId?: string; codigoProduto?: string; gestor?: string };
    return p.tipo === 'fora-do-local' && p.sessaoId === sessaoId && p.codigoProduto === codigoProduto ? p.gestor ?? 'gestor' : null;
  } catch {
    return null;
  }
}

// Local finalizado só reabre com autorização (chamado #303). "Finalizado" é:
// alguém finalizou a 1ª contagem dele e ninguém mais está contando ali agora
// — duas pessoas dividindo um local grande continuam podendo entrar nele.
//
// Sem autorização, o pedido vai pro gestor (um por pessoa e local) e o bipe
// é recusado. Com ela, devolve a autorização, que abrirLocal marca como usada.
async function autorizacaoParaReabrir(usuario: Usuario, contagem: { id: string; nome: string }, codigo: string, nomeLocal: string) {
  const finalizada = await prisma.contagemLivreSessao.findFirst({
    where: { contagemId: contagem.id, localCodigo: codigo, numeroContagem: 1, finalizadaEm: { not: null } },
    orderBy: { finalizadaEm: 'desc' },
    include: { usuario: { select: { nome: true } } },
  });
  if (!finalizada?.finalizadaEm) return null;
  const alguemContando = await prisma.contagemLivreSessao.findFirst({
    where: { contagemId: contagem.id, localCodigo: codigo, numeroContagem: 1, finalizadaEm: null, usuarioId: { not: usuario.id } },
    select: { id: true },
  });
  if (alguemContando) return null;

  const pedidos = await prisma.contagemLivreReabertura.findMany({
    where: { contagemId: contagem.id, localCodigo: codigo, solicitanteId: usuario.id, status: { in: ['PENDENTE', 'AUTORIZADA'] } },
    include: { decididaPor: { select: { nome: true } } },
    orderBy: { solicitadaEm: 'desc' },
  });
  const autorizada = pedidos.find((p) => p.status === 'AUTORIZADA');
  if (autorizada) return autorizada;

  const quando = `${finalizada.finalizadaEm.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' })} às ${finalizada.finalizadaEm.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}`;
  if (pedidos.length === 0) {
    const pedido = await prisma.contagemLivreReabertura.create({
      data: {
        contagemId: contagem.id,
        localCodigo: codigo,
        local: nomeLocal,
        solicitanteId: usuario.id,
        finalizadoPor: finalizada.usuario.nome,
        finalizadoEm: finalizada.finalizadaEm,
      },
    });
    void registrarLog(usuario.id, 'REABERTURA_PEDIDA', `Pediu para reabrir ${nomeLocal} em "${contagem.nome}" (finalizado por ${finalizada.usuario.nome} em ${quando}).`, {
      contagemId: contagem.id,
      localCodigo: codigo,
      reaberturaId: pedido.id,
    });
    void criarNotificacao('REABERTURA_PEDIDA', `reabertura:${pedido.id}`, 'Pedido para reabrir local', `${usuario.nome} pediu para reabrir ${nomeLocal}. Autorize ou recuse no painel, em Contagem.`).catch(() => {});
  }
  throw new ErroContagemLivre(
    `${nomeLocal} foi finalizado por ${finalizada.usuario.nome} em ${quando}. Solicite autorização ao gestor: o pedido já foi enviado para o painel. Quando ele autorizar, bipe a etiqueta de novo.`,
    'REABERTURA_PENDENTE'
  );
}

export interface ReaberturaDTO {
  id: string;
  contagemId: string;
  contagem: string;
  localCodigo: string;
  local: string;
  status: 'PENDENTE' | 'AUTORIZADA' | 'RECUSADA' | 'USADA';
  solicitante: string;
  solicitadaEm: string;
  finalizadoPor: string;
  finalizadoEm: string;
  motivo: string | null;
  decididaPor: string | null;
  decididaEm: string | null;
  usadaEm: string | null;
}

// Pendentes primeiro; com `todas`, também o histórico (últimas 200).
export async function listarReaberturas(todas: boolean): Promise<ReaberturaDTO[]> {
  const lista = await prisma.contagemLivreReabertura.findMany({
    where: todas ? {} : { status: 'PENDENTE' },
    include: {
      contagem: { select: { nome: true } },
      solicitante: { select: { nome: true } },
      decididaPor: { select: { nome: true } },
    },
    orderBy: { solicitadaEm: 'desc' },
    take: 200,
  });
  return lista.map((r) => ({
    id: r.id,
    contagemId: r.contagemId,
    contagem: r.contagem.nome,
    localCodigo: r.localCodigo,
    local: r.local,
    status: r.status,
    solicitante: r.solicitante.nome,
    solicitadaEm: r.solicitadaEm.toISOString(),
    finalizadoPor: r.finalizadoPor,
    finalizadoEm: r.finalizadoEm.toISOString(),
    motivo: r.motivo,
    decididaPor: r.decididaPor?.nome ?? null,
    decididaEm: r.decididaEm?.toISOString() ?? null,
    usadaEm: r.usadaEm?.toISOString() ?? null,
  }));
}

// Autorizar exige motivo ("item encontrado depois"); recusar, não. Fica
// gravado quem decidiu e quando, no pedido e no log.
export async function decidirReabertura(input: { reaberturaId: string; usuarioId: string; autorizar: boolean; motivo?: string }): Promise<ReaberturaDTO> {
  const quem = await prisma.usuario.findUniqueOrThrow({ where: { id: input.usuarioId } });
  const motivo = input.motivo?.trim() ?? '';
  if (input.autorizar && motivo.length < 5) {
    throw new ErroContagemLivre('Informe o motivo da reabertura (por exemplo, "item encontrado depois").', 'MOTIVO_OBRIGATORIO');
  }
  const pedido = await prisma.contagemLivreReabertura.findUnique({ where: { id: input.reaberturaId }, include: { contagem: { select: { nome: true } } } });
  if (!pedido) throw new ErroContagemLivre('Pedido não encontrado.', 'NAO_ENCONTRADA');
  // A condição no update evita duas decisões ao mesmo tempo no mesmo pedido.
  const { count } = await prisma.contagemLivreReabertura.updateMany({
    where: { id: pedido.id, status: 'PENDENTE' },
    data: { status: input.autorizar ? 'AUTORIZADA' : 'RECUSADA', motivo: motivo || null, decididaPorId: quem.id, decididaEm: new Date() },
  });
  if (count === 0) throw new ErroContagemLivre('Esse pedido já foi decidido.', 'JA_DECIDIDA');

  void registrarLog(
    quem.id,
    input.autorizar ? 'REABERTURA_AUTORIZADA' : 'REABERTURA_RECUSADA',
    `${input.autorizar ? 'Autorizou' : 'Recusou'} reabrir ${pedido.local} em "${pedido.contagem.nome}" (${nomePapel(quem.role)})${motivo ? `: ${motivo}` : ''}.`,
    { contagemId: pedido.contagemId, localCodigo: pedido.localCodigo, reaberturaId: pedido.id }
  );
  void notificarUsuario(
    'REABERTURA_DECIDIDA',
    `reabertura:${pedido.id}`,
    input.autorizar ? 'Reabertura autorizada' : 'Reabertura recusada',
    input.autorizar
      ? `${quem.nome} autorizou reabrir ${pedido.local}. Bipe a etiqueta do local para continuar.`
      : `${quem.nome} não autorizou reabrir ${pedido.local}${motivo ? `: ${motivo}` : '.'}`,
    pedido.solicitanteId
  ).catch(() => {});

  return (await listarReaberturas(true)).find((r) => r.id === pedido.id)!;
}

async function sessaoAbertaDe(usuario: Usuario, sessaoId: string) {
  const sessao = await prisma.contagemLivreSessao.findUnique({ where: { id: sessaoId } });
  if (!sessao || sessao.usuarioId !== usuario.id) throw new ErroContagemLivre('Local não encontrado.', 'NAO_ENCONTRADA');
  if (sessao.finalizadaEm) {
    throw new ErroContagemLivre('Esse local já foi finalizado. Para continuar nele, bipe a etiqueta: reabrir pede autorização do gestor.', 'SESSAO_FINALIZADA');
  }
  const contagem = await contagemAtivaVisivel(usuario, sessao.contagemId);
  return { sessao, contagem };
}

export interface ProdutoConferidoDTO {
  codigoProduto: string;
  descricao: string;
  unidade: string;
  empresaCodigo: string;
  // O código lido é de caixa/pacote: quem conta precisa saber que 1 bipe não
  // é 1 peça (ver getProdutoPorCodigoBarras).
  unidadeDoCodigo: { unidade: string; equivale: number } | null;
}

export type ConferenciaProdutoDTO =
  | { status: 'OK'; produto: ProdutoConferidoDTO; foraDoLocal: boolean }
  | { status: 'VARIOS'; produtos: ProdutoConferidoDTO[]; mensagem: string }
  | { status: 'FORA_DO_LOCAL'; produto: ProdutoConferidoDTO; mensagem: string }
  | { status: 'JA_CONTADO'; produto: ProdutoConferidoDTO; mensagem: string }
  | { status: 'NAO_PEDIDO'; produto: ProdutoConferidoDTO; mensagem: string }
  | { status: 'ETIQUETA_DE_LOCAL'; mensagem: string }
  | { status: 'NAO_IDENTIFICADO'; mensagem: string };

interface Candidato {
  codigoProduto: string;
  descricao: string;
  unidade: string;
  unidadeDoCodigo: { unidade: string; equivale: number } | null;
}

// Quais produtos o código lido pode ser. A ordem é da certeza pro palpite:
// SKU que está na cópia, código de barras do ERP (TGFVOA/TGFBAR) e CODPROD,
// e por fim o que bipes anteriores já ensinaram.
async function candidatosDoCodigo(contagemId: string, lido: string): Promise<{ etiquetaDeLocal: boolean; candidatos: Candidato[] }> {
  const porCodigo = new Map<string, Candidato>();

  const sku = await prisma.contagemLivreEstoque.findFirst({
    where: { contagemId, codigoProduto: lido },
    select: { codigoProduto: true, descricao: true, unidade: true },
  });
  if (sku) porCodigo.set(sku.codigoProduto, { ...sku, unidadeDoCodigo: null });

  const [resposta, aprendidos, ehLocalDaCopia] = await Promise.all([
    resolverProdutoDoBipe(lido),
    prisma.contagemLivreRegistro.findMany({
      where: { codigoBipado: lido },
      select: { codigoProduto: true, descricao: true, unidade: true },
      distinct: ['codigoProduto'],
      take: 10,
    }),
    prisma.contagemLivreEstoque.findFirst({ where: { contagemId, localCodigo: lido }, select: { id: true } }),
  ]);

  for (const p of resposta.produtos) {
    if (porCodigo.has(p.codigoProduto)) continue;
    porCodigo.set(p.codigoProduto, {
      codigoProduto: p.codigoProduto,
      descricao: p.descricao,
      unidade: p.unidade,
      unidadeDoCodigo: p.unidadeDoCodigo ?? null,
    });
  }
  for (const a of aprendidos) {
    if (!porCodigo.has(a.codigoProduto)) porCodigo.set(a.codigoProduto, { ...a, unidadeDoCodigo: null });
  }

  return {
    // Só vale como etiqueta de local quando o código não resolveu em produto
    // nenhum: um SKU pode coincidir com o número de um local.
    etiquetaDeLocal: porCodigo.size === 0 && (resposta.ehEtiquetaDeLocal || ehLocalDaCopia !== null),
    candidatos: [...porCodigo.values()],
  };
}

async function produtoPorCodigo(contagemId: string, codigoProduto: string): Promise<Candidato | null> {
  const daCopia = await prisma.contagemLivreEstoque.findFirst({
    where: { contagemId, codigoProduto },
    select: { codigoProduto: true, descricao: true, unidade: true },
  });
  if (daCopia) return { ...daCopia, unidadeDoCodigo: null };
  const doSankhya = (await buscarProdutosSankhya(codigoProduto)).find((p) => p.codigoProduto === codigoProduto);
  return doSankhya
    ? { codigoProduto: doSankhya.codigoProduto, descricao: doSankhya.descricao, unidade: doSankhya.unidade, unidadeDoCodigo: null }
    : null;
}

const quando = (d: Date) =>
  d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

// A conferência do bipe, ANTES de digitar a quantidade: a pessoa descobre na
// hora que o produto não é do local ou já foi contado, e não depois de contar
// as peças. O registro repete a mesma conferência (o app não é fonte de
// verdade) — é uma regra só, nos dois lugares.
export async function conferirProduto(input: {
  usuarioId: string;
  sessaoId: string;
  codigo?: string;
  codigoProduto?: string;
  confirmarForaDoLocal?: boolean;
}): Promise<ConferenciaProdutoDTO> {
  const usuario = await usuarioAtivo(input.usuarioId);
  const { sessao, contagem } = await sessaoAbertaDe(usuario, input.sessaoId);
  return conferir(usuario, sessao, contagem, input);
}

async function conferir(
  usuario: Usuario,
  sessao: LinhaSessao,
  contagem: LinhaContagem,
  input: { codigo?: string; codigoProduto?: string; confirmarForaDoLocal?: boolean; liberacao?: string }
): Promise<ConferenciaProdutoDTO> {
  let candidatos: Candidato[];
  if (input.codigoProduto?.trim()) {
    const p = await produtoPorCodigo(contagem.id, input.codigoProduto.trim());
    if (!p) return { status: 'NAO_IDENTIFICADO', mensagem: 'Produto não encontrado no Sankhya.' };
    // A unidade do código lido acompanha o produto escolhido da lista, quando
    // a escolha veio de um bipe ambíguo.
    if (input.codigo?.trim()) {
      const doBipe = (await candidatosDoCodigo(contagem.id, input.codigo.trim())).candidatos.find(
        (c) => c.codigoProduto === p.codigoProduto
      );
      if (doBipe?.unidadeDoCodigo) p.unidadeDoCodigo = doBipe.unidadeDoCodigo;
    }
    candidatos = [p];
  } else {
    const lido = input.codigo?.trim() ?? '';
    if (!lido) return { status: 'NAO_IDENTIFICADO', mensagem: 'Nenhum código lido.' };
    const r = await candidatosDoCodigo(contagem.id, lido);
    if (r.etiquetaDeLocal) {
      return { status: 'ETIQUETA_DE_LOCAL', mensagem: 'Essa é a etiqueta de um local. Bipe o código do produto.' };
    }
    if (r.candidatos.length === 0) {
      return { status: 'NAO_IDENTIFICADO', mensagem: 'Código não identificado. Procure o produto pelo nome ou SKU.' };
    }
    candidatos = r.candidatos;
  }

  const noLocal = await prisma.contagemLivreEstoque.findMany({
    where: {
      contagemId: contagem.id,
      localCodigo: sessao.localCodigo,
      codigoProduto: { in: candidatos.map((c) => c.codigoProduto) },
    },
    select: { codigoProduto: true, empresaCodigo: true },
  });
  const empresaNoLocal = new Map(noLocal.map((n) => [n.codigoProduto, n.empresaCodigo]));

  const comEmpresa = async (c: Candidato): Promise<ProdutoConferidoDTO> => {
    let empresa = empresaNoLocal.get(c.codigoProduto) ?? sessao.empresaCodigo;
    if (!empresa) {
      const qualquer = await prisma.contagemLivreEstoque.findFirst({
        where: { contagemId: contagem.id, codigoProduto: c.codigoProduto },
        select: { empresaCodigo: true },
      });
      empresa = qualquer?.empresaCodigo ?? contagem.empresas[0];
    }
    return { ...c, empresaCodigo: empresa };
  };

  // --- Recontagem: só o que o gestor pediu ali.
  if (sessao.numeroContagem >= 2) {
    const pedidas = await recontagensDoLocalPara(contagem.id, sessao.localCodigo, usuario, true, sessao.numeroContagem);
    const daLista = candidatos.filter((c) => pedidas.some((p) => p.codigoProduto === c.codigoProduto));
    if (daLista.length === 0) {
      return {
        status: 'NAO_PEDIDO',
        produto: await comEmpresa(candidatos[0]),
        mensagem: 'Esse produto não está na recontagem deste local.',
      };
    }
    if (daLista.length > 1) {
      return { status: 'VARIOS', produtos: await Promise.all(daLista.map(comEmpresa)), mensagem: 'Esse código serve pra mais de um produto. Escolha o que está contando.' };
    }
    const alvo = daLista[0];
    const pedido = pedidas.find((p) => p.codigoProduto === alvo.codigoProduto)!;
    const produto = { ...alvo, empresaCodigo: pedido.empresaCodigo };
    if (pedido.concluidaEm) {
      return { status: 'JA_CONTADO', produto, mensagem: 'Esse produto já foi recontado.' };
    }
    const outro = await donoDeOutro(contagem.id, produto, sessao.localCodigo, sessao.numeroContagem, usuario.id);
    if (outro) return { status: 'JA_CONTADO', produto, mensagem: outro };
    return { status: 'OK', produto, foraDoLocal: !empresaNoLocal.has(alvo.codigoProduto) };
  }

  // --- 1ª contagem.
  const noLocalCandidatos = candidatos.filter((c) => empresaNoLocal.has(c.codigoProduto));
  const escolhidos = noLocalCandidatos.length > 0 ? noLocalCandidatos : candidatos;
  if (escolhidos.length > 1) {
    return {
      status: 'VARIOS',
      produtos: await Promise.all(escolhidos.map(comEmpresa)),
      mensagem: 'Esse código serve pra mais de um produto. Escolha o que está contando.',
    };
  }

  const produto = await comEmpresa(escolhidos[0]);
  const foraDoLocal = !empresaNoLocal.has(produto.codigoProduto);

  // Trava de local ligada: fora do local só com a senha do gestor.
  if (foraDoLocal && contagem.travaLocal && !lerLiberacao(input.liberacao, sessao.id, produto.codigoProduto)) {
    return {
      status: 'FORA_DO_LOCAL',
      produto,
      mensagem: `${produto.descricao} não consta em ${sessao.local} na cópia de estoque. Para registrar aqui, o gestor precisa liberar com a senha dele.`,
    };
  }

  // Outra pessoa já contou: bloqueado SEMPRE, com a trava ligada ou não.
  const outro = await donoDeOutro(contagem.id, produto, sessao.localCodigo, 1, usuario.id);
  if (outro) return { status: 'JA_CONTADO', produto, mensagem: outro };

  // A própria pessoa: só com a trava ligada. Desligada, ela soma em partes.
  if (contagem.travaDuplicada) {
    const meu = await prisma.contagemLivreRegistro.findFirst({
      where: {
        contagemId: contagem.id,
        codigoProduto: produto.codigoProduto,
        localCodigo: sessao.localCodigo,
        empresaCodigo: produto.empresaCodigo,
        numeroContagem: 1,
        usuarioId: usuario.id,
      },
    });
    if (meu) {
      return {
        status: 'JA_CONTADO',
        produto,
        mensagem: `Você já contou esse produto aqui às ${quando(meu.registradoEm)}. Pra corrigir, apague o registro em "O que já contei".`,
      };
    }
  }

  return { status: 'OK', produto, foraDoLocal };
}

// Se o item já tem dono e o dono é outra pessoa, devolve a frase pra ela.
async function donoDeOutro(
  contagemId: string,
  produto: { codigoProduto: string; empresaCodigo: string },
  localCodigo: string,
  numero: number,
  usuarioId: string
): Promise<string | null> {
  const dono = await prisma.contagemLivreItemDono.findUnique({
    where: { chave: chaveItem(contagemId, produto.codigoProduto, localCodigo, produto.empresaCodigo, numero) },
  });
  if (!dono || dono.usuarioId === usuarioId) return null;
  const quem = await prisma.usuario.findUnique({ where: { id: dono.usuarioId }, select: { nome: true } });
  return `Esse produto já foi contado neste local por ${quem?.nome ?? 'outra pessoa'} às ${quando(dono.criadoEm)}.`;
}

export async function registrar(input: {
  usuarioId: string;
  sessaoId: string;
  codigoProduto: string;
  quantidade: number;
  codigoBipado?: string;
  iniciadoEm?: string;
  confirmarForaDoLocal?: boolean;
  liberacao?: string;
  foto?: { buffer: Buffer; mimeType: string };
}): Promise<RegistroLivreDTO & { divergente: boolean }> {
  const usuario = await usuarioAtivo(input.usuarioId);
  const { sessao, contagem } = await sessaoAbertaDe(usuario, input.sessaoId);

  if (!Number.isFinite(input.quantidade) || input.quantidade < 0 || input.quantidade > 10_000_000) {
    throw new ErroContagemLivre('Informe a quantidade contada.', 'QUANTIDADE');
  }
  const quantidade = Math.round(input.quantidade * 1000) / 1000;

  if (contagem.fotoObrigatoria && !input.foto) {
    throw new ErroContagemLivre('Tire a foto antes de registrar.', 'FOTO_OBRIGATORIA');
  }
  validarFotoContagem(input.foto);

  const conferido = await conferir(usuario, sessao, contagem, {
    codigoProduto: input.codigoProduto,
    codigo: input.codigoBipado,
    confirmarForaDoLocal: input.confirmarForaDoLocal,
    liberacao: input.liberacao,
  });
  if (conferido.status !== 'OK') {
    throw new ErroContagemLivre(
      'mensagem' in conferido ? conferido.mensagem : 'Não foi possível conferir o produto.',
      conferido.status
    );
  }
  const { produto, foraDoLocal } = conferido;

  // Hora em que a pessoa bipou o produto, vinda do celular. Só vale se for
  // plausível: no futuro ou de mais de um dia atrás vira "agora".
  const agora = new Date();
  const informado = input.iniciadoEm ? new Date(input.iniciadoEm) : null;
  const iniciadoEm =
    informado && !Number.isNaN(informado.getTime()) && informado <= agora && agora.getTime() - informado.getTime() < 86_400_000
      ? informado
      : agora;

  const numero = sessao.numeroContagem;
  // Fora do local também passa pelo limite: sem saldo aqui, qualquer quantidade
  // pede o gestor. Só não pede de novo quem o gestor acabou de liberar com a
  // senha, na trava de local.
  const liberadoPeloGestor = foraDoLocal && !!lerLiberacao(input.liberacao, sessao.id, produto.codigoProduto);
  const avaliacao = liberadoPeloGestor ? null : await avaliarDivergencia(contagem, sessao, produto, numero, quantidade);
  const fotoChave = input.foto
    ? await uploadFotoContagem(
        `livre-${contagem.id}-${produto.codigoProduto}-${sessao.localCodigo}`,
        numero,
        input.foto.buffer,
        input.foto.mimeType
      )
    : null;

  // O item ganha dono ANTES do registro. O índice do banco decide quem chegou
  // primeiro, então dois celulares no mesmo instante não furam: o segundo
  // recebe a recusa, com o nome de quem contou.
  const chaveDoItem = chaveItem(contagem.id, produto.codigoProduto, sessao.localCodigo, produto.empresaCodigo, numero);
  let donoNovo = false;
  try {
    await prisma.contagemLivreItemDono.create({ data: { chave: chaveDoItem, contagemId: contagem.id, usuarioId: usuario.id } });
    donoNovo = true;
  } catch (erro) {
    if ((erro as { code?: string }).code !== 'P2002') throw erro;
    const dono = await prisma.contagemLivreItemDono.findUnique({ where: { chave: chaveDoItem } });
    if (dono && dono.usuarioId !== usuario.id) {
      if (fotoChave) await removerFotoContagem(fotoChave).catch(() => undefined);
      const quem = await prisma.usuario.findUnique({ where: { id: dono.usuarioId }, select: { nome: true } });
      throw new ErroContagemLivre(`Esse produto acabou de ser contado neste local por ${quem?.nome ?? 'outra pessoa'}.`, 'JA_CONTADO');
    }
  }

  // Recontagem é sempre única por item; a 1ª, só com a trava ligada.
  const chaveUnica =
    numero >= 2 || contagem.travaDuplicada
      ? `${contagem.id}|${produto.codigoProduto}|${sessao.localCodigo}|${produto.empresaCodigo}|${numero}`
      : null;

  let criado;
  try {
    criado = await prisma.contagemLivreRegistro.create({
      data: {
        contagemId: contagem.id,
        sessaoId: sessao.id,
        numeroContagem: numero,
        empresaCodigo: produto.empresaCodigo,
        codigoProduto: produto.codigoProduto,
        descricao: produto.descricao,
        unidade: produto.unidade,
        localCodigo: sessao.localCodigo,
        local: sessao.local,
        quantidade,
        foraDoLocal,
        codigoBipado: input.codigoBipado?.trim() || null,
        usuarioId: usuario.id,
        iniciadoEm,
        fotoChave,
        chaveUnica,
        foraDoLocalAutorizadoPor: foraDoLocal ? lerLiberacao(input.liberacao, sessao.id, produto.codigoProduto) : null,
        aguardandoAutorizacao: avaliacao?.excede ?? false,
        percentualDivergencia: avaliacao?.excede ? avaliacao.percentual : null,
        limiteAplicado: avaliacao?.excede ? avaliacao.limite : null,
      },
    });
  } catch (erro) {
    if (fotoChave) await removerFotoContagem(fotoChave).catch(() => undefined);
    if (donoNovo) await prisma.contagemLivreItemDono.delete({ where: { chave: chaveDoItem } }).catch(() => undefined);
    if ((erro as { code?: string }).code === 'P2002') {
      throw new ErroContagemLivre('Esse produto acabou de ser contado neste local por outra pessoa.', 'JA_CONTADO');
    }
    throw erro;
  }

  if (numero >= 2) {
    await prisma.contagemLivreRecontagem.updateMany({
      where: {
        contagemId: contagem.id,
        codigoProduto: produto.codigoProduto,
        localCodigo: sessao.localCodigo,
        empresaCodigo: produto.empresaCodigo,
        numero,
      },
      data: { concluidaEm: agora },
    });
  }

  void registrarLog(
    usuario.id,
    'ITEM_REGISTRADO',
    `${numero === 3 ? 'Fez a 3ª contagem de' : numero === 2 ? 'Recontou' : 'Contou'} ${produto.descricao} em ${sessao.local}${foraDoLocal ? ' (fora do local)' : ''}.`,
    { contagemId: contagem.id, codigoProduto: produto.codigoProduto, localCodigo: sessao.localCodigo, numeroContagem: numero }
  );
  return { ...montarRegistro(criado, true), divergente: criado.aguardandoAutorizacao || (foraDoLocal ? false : await divergeNoLocal(criado)) };
}

// "Identificar divergência na hora": o que esta pessoa já registrou do
// produto aqui bate com o disponível da cópia? Só diz sim ou não. O número
// do sistema nunca vai pro celular: a contagem continua cega.
async function divergeNoLocal(r: { contagemId: string; codigoProduto: string; localCodigo: string; empresaCodigo: string; numeroContagem: number }) {
  const [naCopia, contado] = await Promise.all([
    prisma.contagemLivreEstoque.findFirst({
      where: { contagemId: r.contagemId, codigoProduto: r.codigoProduto, localCodigo: r.localCodigo, empresaCodigo: r.empresaCodigo },
      select: { quantidadeTotal: true, quantidadeReservada: true },
    }),
    prisma.contagemLivreRegistro.aggregate({
      where: { contagemId: r.contagemId, codigoProduto: r.codigoProduto, localCodigo: r.localCodigo, empresaCodigo: r.empresaCodigo, numeroContagem: r.numeroContagem },
      _sum: { quantidade: true },
    }),
  ]);
  const disponivel = naCopia ? naCopia.quantidadeTotal - naCopia.quantidadeReservada : 0;
  return Math.round(((contado._sum.quantidade ?? 0) - disponivel) * 1000) !== 0;
}

// ---- Autorização de divergência (chamado #571) -----------------------------
//
// Acima do limite, o registro é gravado mas não entra no relatório até o
// gestor decidir: na hora, com login e senha no celular de quem conta, ou pela
// fila no painel. O número do sistema nunca vai para o celular.

const ruaDoLocal = (nome: string) => {
  const m = /\bRUA\s*0*(\d+)/i.exec(nome);
  return m ? `RUA ${m[1]}` : null;
};

// O limite que vale para o item: a regra mais específica, ou o da contagem.
async function limiteDoItem(contagem: { id: string; limiteDivergencia: number | null }, codigoProduto: string, localCodigo: string, local: string) {
  if (contagem.limiteDivergencia === null) return null;
  const rua = ruaDoLocal(local);
  const regras = await prisma.contagemLivreRegraDivergencia.findMany({
    where: {
      contagemId: contagem.id,
      OR: [
        { tipo: 'PRODUTO', valor: codigoProduto },
        { tipo: 'LOCAL', valor: localCodigo },
        ...(rua ? [{ tipo: 'RUA', valor: rua }] : []),
      ],
    },
  });
  for (const tipo of ['PRODUTO', 'LOCAL', 'RUA']) {
    const regra = regras.find((r) => r.tipo === tipo);
    if (regra) return regra.percentual;
  }
  return contagem.limiteDivergencia;
}

// Percentual da diferença sobre o disponível. Sem disponível não há base: quem
// achou alguma coisa ali passa do limite, e o percentual fica nulo.
async function avaliarDivergencia(
  contagem: { id: string; limiteDivergencia: number | null },
  sessao: { localCodigo: string; local: string },
  produto: { codigoProduto: string; empresaCodigo: string },
  numero: number,
  quantidade: number
): Promise<{ excede: boolean; percentual: number | null; limite: number } | null> {
  const limite = await limiteDoItem(contagem, produto.codigoProduto, sessao.localCodigo, sessao.local);
  if (limite === null) return null;
  const onde = { contagemId: contagem.id, codigoProduto: produto.codigoProduto, localCodigo: sessao.localCodigo, empresaCodigo: produto.empresaCodigo };
  const [naCopia, jaContado] = await Promise.all([
    prisma.contagemLivreEstoque.findFirst({ where: onde, select: { quantidadeTotal: true, quantidadeReservada: true } }),
    prisma.contagemLivreRegistro.aggregate({ where: { ...onde, numeroContagem: numero }, _sum: { quantidade: true } }),
  ]);
  const disponivel = naCopia ? naCopia.quantidadeTotal - naCopia.quantidadeReservada : 0;
  const contado = (jaContado._sum.quantidade ?? 0) + quantidade;
  if (disponivel <= 0) return { excede: contado > 0, percentual: null, limite };
  const percentual = Math.round((Math.abs(contado - disponivel) / disponivel) * 1000) / 10;
  return { excede: percentual > limite, percentual, limite };
}

export async function autorizarDivergenciaComSenha(input: { usuarioId: string; registroId: string; login: string; senha: string }): Promise<RegistroLivreDTO> {
  const usuario = await usuarioAtivo(input.usuarioId);
  const registro = await prisma.contagemLivreRegistro.findUnique({ where: { id: input.registroId }, include: { sessao: { select: { finalizadaEm: true } } } });
  if (!registro || registro.usuarioId !== usuario.id) throw new ErroContagemLivre('Registro não encontrado.', 'NAO_ENCONTRADA');
  if (!registro.aguardandoAutorizacao) return montarRegistro(registro, registro.sessao.finalizadaEm === null);

  const gestor = await prisma.usuario.findUnique({ where: { login: input.login.trim() } });
  const valido = gestor && gestor.ativo && (await conferirHash(input.senha, gestor.senhaHash));
  const podeAutorizar = gestor && valido && (gestor.role === 'ADMIN' || gestor.role === 'GESTOR');
  if (!podeAutorizar) {
    void registrarLog(usuario.id, 'DIVERGENCIA_SENHA_NEGADA', `Autorização de divergência recusada para ${registro.descricao} em ${registro.local} (login "${input.login.trim()}").`, {
      contagemId: registro.contagemId,
      registroId: registro.id,
    });
    throw new ErroContagemLivre(
      !gestor || !valido ? 'Login ou senha do gestor não conferem.' : 'Esse login não pode autorizar: precisa ser gestor ou administrador.',
      'LIBERACAO_RECUSADA'
    );
  }
  if (gestor.id === registro.usuarioId) throw new ErroContagemLivre('Quem contou não pode autorizar a própria contagem.', 'LIBERACAO_RECUSADA');
  const autorizado = await marcarAutorizado(registro, gestor, 'senha no celular');
  return montarRegistro(autorizado, registro.sessao.finalizadaEm === null);
}

async function marcarAutorizado(registro: LinhaRegistro, gestor: { id: string; nome: string }, como: string, motivo?: string) {
  const autorizado = await prisma.contagemLivreRegistro.update({
    where: { id: registro.id },
    data: { aguardandoAutorizacao: false, divergenciaAutorizadaPor: gestor.nome, divergenciaAutorizadaEm: new Date() },
  });
  esquecerRelatorio(registro.contagemId);
  const percentual = registro.percentualDivergencia === null ? 'sem saldo no sistema' : `${registro.percentualDivergencia}%`;
  void registrarLog(
    gestor.id,
    'DIVERGENCIA_AUTORIZADA',
    `Autorizou a divergência de ${registro.descricao} em ${registro.local}: ${registro.quantidade} ${registro.unidade} (${percentual}), por ${como}.${motivo ? ` Motivo: ${motivo}` : ''}`,
    { contagemId: registro.contagemId, registroId: registro.id, codigoProduto: registro.codigoProduto, localCodigo: registro.localCodigo, motivo }
  );
  return autorizado;
}

export interface AutorizacaoDivergenciaDTO {
  registroId: string;
  contagem: string;
  codigoProduto: string;
  descricao: string;
  unidade: string;
  localCodigo: string;
  local: string;
  numeroContagem: number;
  quantidade: number;
  disponivel: number;
  percentual: number | null;
  limite: number | null;
  usuario: string;
  registradoEm: string;
  temFoto: boolean;
}

export async function listarAutorizacoesDivergencia(): Promise<AutorizacaoDivergenciaDTO[]> {
  const registros = await prisma.contagemLivreRegistro.findMany({
    where: { aguardandoAutorizacao: true, contagem: { status: 'ATIVA' } },
    include: { usuario: { select: { nome: true } }, contagem: { select: { nome: true } } },
    orderBy: { registradoEm: 'asc' },
    take: 500,
  });
  const copia = await prisma.contagemLivreEstoque.findMany({
    where: { OR: registros.map((r) => ({ contagemId: r.contagemId, codigoProduto: r.codigoProduto, localCodigo: r.localCodigo, empresaCodigo: r.empresaCodigo })) },
    select: { contagemId: true, codigoProduto: true, localCodigo: true, empresaCodigo: true, quantidadeTotal: true, quantidadeReservada: true },
  });
  const chave = (r: { contagemId: string; codigoProduto: string; localCodigo: string; empresaCodigo: string }) => `${r.contagemId}|${r.codigoProduto}|${r.localCodigo}|${r.empresaCodigo}`;
  const disponivel = new Map(copia.map((e) => [chave(e), Math.round((e.quantidadeTotal - e.quantidadeReservada) * 1000) / 1000]));
  return registros.map((r) => ({
    registroId: r.id,
    contagem: r.contagem.nome,
    codigoProduto: r.codigoProduto,
    descricao: r.descricao,
    unidade: r.unidade,
    localCodigo: r.localCodigo,
    local: r.local,
    numeroContagem: r.numeroContagem,
    quantidade: r.quantidade,
    disponivel: disponivel.get(chave(r)) ?? 0,
    percentual: r.percentualDivergencia,
    limite: r.limiteAplicado,
    usuario: r.usuario.nome,
    registradoEm: r.registradoEm.toISOString(),
    temFoto: !!r.fotoChave,
  }));
}

export async function decidirDivergencia(input: { usuarioId: string; registroId: string; autorizar: boolean; motivo?: string }): Promise<void> {
  const gestor = await usuarioAtivo(input.usuarioId);
  const registro = await prisma.contagemLivreRegistro.findUnique({ where: { id: input.registroId } });
  if (!registro || !registro.aguardandoAutorizacao) throw new ErroContagemLivre('Essa contagem não está mais aguardando autorização.', 'NAO_ENCONTRADA');
  if (registro.usuarioId === gestor.id) throw new ErroContagemLivre('Quem contou não pode decidir a própria contagem.');
  const motivo = input.motivo?.trim() || undefined;
  if (input.autorizar) {
    await marcarAutorizado(registro, gestor, 'painel', motivo);
    return;
  }
  if ((motivo ?? '').length < 5) throw new ErroContagemLivre('Escreva o motivo da recusa (mínimo 5 caracteres).');
  await removerRegistro(registro);
  const contador = (await prisma.usuario.findUnique({ where: { id: registro.usuarioId }, select: { nome: true } }))?.nome ?? 'outra pessoa';
  void registrarLog(gestor.id, 'DIVERGENCIA_RECUSADA', `Recusou a contagem de ${registro.descricao} em ${registro.local}: ${registro.quantidade} ${registro.unidade}, contado por ${contador}. Motivo: ${motivo}`, {
    contagemId: registro.contagemId,
    registroId: registro.id,
    codigoProduto: registro.codigoProduto,
    localCodigo: registro.localCodigo,
    quantidade: registro.quantidade,
    numeroContagem: registro.numeroContagem,
    motivo,
  });
}

// ---- Regras do limite ------------------------------------------------------

export interface RegraDivergenciaDTO {
  id: string;
  tipo: 'PRODUTO' | 'LOCAL' | 'RUA';
  valor: string;
  percentual: number;
}

export async function listarRegrasDivergencia(contagemId: string): Promise<RegraDivergenciaDTO[]> {
  const regras = await prisma.contagemLivreRegraDivergencia.findMany({ where: { contagemId }, orderBy: [{ tipo: 'asc' }, { valor: 'asc' }] });
  return regras.map((r) => ({ id: r.id, tipo: r.tipo as RegraDivergenciaDTO['tipo'], valor: r.valor, percentual: r.percentual }));
}

export async function salvarRegraDivergencia(input: { contagemId: string; tipo: RegraDivergenciaDTO['tipo']; valor: string; percentual: number; usuarioId: string }): Promise<RegraDivergenciaDTO> {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: input.contagemId } });
  if (!contagem) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  const bruto = input.valor.trim();
  const numeroDaRua = /(\d+)/.exec(bruto)?.[1];
  if (input.tipo === 'RUA' && !numeroDaRua) throw new ErroContagemLivre('Informe o número da rua. Ex.: 12');
  const valor = input.tipo === 'RUA' ? `RUA ${Number(numeroDaRua)}` : bruto;
  if (!valor) throw new ErroContagemLivre('Informe o código.');
  const regra = await prisma.contagemLivreRegraDivergencia.upsert({
    where: { contagemId_tipo_valor: { contagemId: input.contagemId, tipo: input.tipo, valor } },
    update: { percentual: input.percentual },
    create: { contagemId: input.contagemId, tipo: input.tipo, valor, percentual: input.percentual },
  });
  void registrarLog(input.usuarioId, 'CONTAGEM_CONFIGURADA', `Definiu em ${input.percentual}% o limite de divergência de ${input.tipo === 'RUA' ? valor : `${input.tipo === 'PRODUTO' ? 'produto' : 'local'} ${valor}`} em "${contagem.nome}".`, {
    contagemId: input.contagemId,
    campo: 'regraDivergencia',
    tipo: input.tipo,
    valor,
    percentual: input.percentual,
  });
  return { id: regra.id, tipo: input.tipo, valor, percentual: regra.percentual };
}

export async function excluirRegraDivergencia(regraId: string, usuarioId: string): Promise<void> {
  const regra = await prisma.contagemLivreRegraDivergencia.findUnique({ where: { id: regraId }, include: { contagem: { select: { nome: true } } } });
  if (!regra) return;
  await prisma.contagemLivreRegraDivergencia.delete({ where: { id: regraId } });
  void registrarLog(usuarioId, 'CONTAGEM_CONFIGURADA', `Removeu o limite de divergência de ${regra.valor} em "${regra.contagem.nome}".`, { contagemId: regra.contagemId, campo: 'regraDivergencia', tipo: regra.tipo, valor: regra.valor });
}

// O contador viu o aviso de divergência e conferiu de novo: fica no log que
// a quantidade foi confirmada.
export async function confirmarDivergencia(usuarioId: string, registroId: string) {
  const usuario = await usuarioAtivo(usuarioId);
  const r = await prisma.contagemLivreRegistro.findUnique({ where: { id: registroId } });
  if (!r || r.usuarioId !== usuario.id) throw new ErroContagemLivre('Registro não encontrado.', 'NAO_ENCONTRADA');
  void registrarLog(usuario.id, 'DIVERGENCIA_CONFIRMADA', `Conferiu de novo e confirmou ${r.quantidade} ${r.unidade} de ${r.descricao} em ${r.local}.`, {
    contagemId: r.contagemId,
    codigoProduto: r.codigoProduto,
    localCodigo: r.localCodigo,
    registroId: r.id,
  });
}

// Quem contou apaga o próprio registro enquanto o local está aberto (é a
// correção de quem digitou errado). O gestor exclui qualquer item, a
// qualquer momento — e isso fica no log com o nome dele.
export async function apagarRegistro(usuarioId: string, registroId: string, motivo?: string): Promise<void> {
  const usuario = await usuarioAtivo(usuarioId);
  const registro = await prisma.contagemLivreRegistro.findUnique({ where: { id: registroId } });
  const gestor = usuario.role === 'ADMIN';
  if (!registro || (!gestor && registro.usuarioId !== usuario.id)) {
    throw new ErroContagemLivre('Registro não encontrado.', 'NAO_ENCONTRADA');
  }
  // Excluir o que outra pessoa contou pede justificativa: ela fica no log.
  const deOutro = registro.usuarioId !== usuario.id;
  if (deOutro && (motivo ?? '').trim().length < 5) {
    throw new ErroContagemLivre('Escreva a justificativa da exclusão (mínimo 5 caracteres).');
  }
  if (!gestor) await sessaoAbertaDe(usuario, registro.sessaoId);

  await removerRegistro(registro);
  const autor = registro.usuarioId === usuario.id ? '' : ` (contado por ${(await prisma.usuario.findUnique({ where: { id: registro.usuarioId }, select: { nome: true } }))?.nome ?? 'outra pessoa'})`;
  const justificativa = deOutro ? ` Justificativa: ${motivo!.trim()}` : '';
  void registrarLog(usuario.id, 'ITEM_APAGADO', `${gestor && deOutro ? 'Excluiu' : 'Apagou'} o registro de ${registro.descricao} em ${registro.local}: ${registro.quantidade} ${registro.unidade}${autor}${registro.numeroContagem >= 2 ? `, ${registro.numeroContagem}ª contagem` : ''}.${justificativa}`, {
    contagemId: registro.contagemId,
    registroId: registro.id,
    codigoProduto: registro.codigoProduto,
    localCodigo: registro.localCodigo,
    quantidade: registro.quantidade,
    numeroContagem: registro.numeroContagem,
    ...(deOutro ? { motivo: motivo!.trim() } : {}),
  });
}

// Tira o registro e desfaz o que ele prendia: foto, dono do item e recontagem.
async function removerRegistro(registro: LinhaRegistro) {
  await prisma.contagemLivreRegistro.delete({ where: { id: registro.id } });
  if (registro.fotoChave) await removerFotoContagem(registro.fotoChave).catch(() => undefined);
  esquecerRelatorio(registro.contagemId);

  // Sem mais nenhum registro daquele item, ele perde o dono e volta a poder
  // ser contado por qualquer um.
  const restantes = await prisma.contagemLivreRegistro.count({
    where: {
      contagemId: registro.contagemId,
      codigoProduto: registro.codigoProduto,
      localCodigo: registro.localCodigo,
      empresaCodigo: registro.empresaCodigo,
      numeroContagem: registro.numeroContagem,
    },
  });
  if (restantes === 0) {
    await prisma.contagemLivreItemDono
      .delete({ where: { chave: chaveItem(registro.contagemId, registro.codigoProduto, registro.localCodigo, registro.empresaCodigo, registro.numeroContagem) } })
      .catch(() => undefined);
  }
  if (registro.numeroContagem >= 2) {
    await prisma.contagemLivreRecontagem.updateMany({
      where: {
        contagemId: registro.contagemId,
        codigoProduto: registro.codigoProduto,
        localCodigo: registro.localCodigo,
        empresaCodigo: registro.empresaCodigo,
        numero: registro.numeroContagem,
      },
      data: { concluidaEm: null },
    });
  }
}

export async function finalizarLocal(usuarioId: string, sessaoId: string): Promise<{ local: string; registros: number }> {
  const usuario = await usuarioAtivo(usuarioId);
  const sessao = await prisma.contagemLivreSessao.findUnique({ where: { id: sessaoId } });
  if (!sessao || sessao.usuarioId !== usuario.id) throw new ErroContagemLivre('Local não encontrado.', 'NAO_ENCONTRADA');
  const registros = await prisma.contagemLivreRegistro.count({ where: { sessaoId: sessao.id } });
  if (!sessao.finalizadaEm) {
    const contagem = await prisma.contagemLivre.findUniqueOrThrow({ where: { id: sessao.contagemId } });
    if (await precisaDoGestorParaFinalizar(sessao, contagem)) {
      throw new ErroContagemLivre(`${sessao.local} ainda tem itens sem contagem. Para finalizar assim, chame o gestor.`, 'ITENS_FALTANDO');
    }
    await prisma.contagemLivreSessao.update({ where: { id: sessao.id }, data: { finalizadaEm: new Date() } });
    void registrarLog(usuario.id, 'LOCAL_FINALIZADO', `Finalizou ${sessao.local} com ${registros} ${registros === 1 ? 'registro' : 'registros'}.`, {
      contagemId: sessao.contagemId,
      localCodigo: sessao.localCodigo,
    });
  }
  return { local: sessao.local, registros };
}

// ---- Trava de finalizar (chamado #574) --------------------------------------
//
// Item da cópia com saldo que ninguém contou no local impede finalizar. O
// gestor libera com login e senha no celular de quem conta, e o que falta entra
// como contado 0. O celular só sabe que falta algo: quais e quantos itens são
// não vão para lá, a contagem continua cega.

async function itensSemContagem(contagemId: string, localCodigo: string) {
  const [naCopia, contados] = await Promise.all([
    prisma.contagemLivreEstoque.findMany({
      where: { contagemId, localCodigo, quantidadeTotal: { gt: 0 } },
      select: { codigoProduto: true, empresaCodigo: true, descricao: true, unidade: true },
    }),
    prisma.contagemLivreRegistro.findMany({
      where: { contagemId, localCodigo, numeroContagem: 1 },
      select: { codigoProduto: true, empresaCodigo: true },
    }),
  ]);
  const jaContados = new Set(contados.map((r) => `${r.codigoProduto}|${r.empresaCodigo}`));
  return naCopia.filter((e) => !jaContados.has(`${e.codigoProduto}|${e.empresaCodigo}`));
}

// A recontagem tem a própria lista de itens e não passa por aqui.
async function precisaDoGestorParaFinalizar(sessao: { contagemId: string; localCodigo: string; numeroContagem: number }, contagem: { travaFinalizar: boolean }) {
  if (!contagem.travaFinalizar || sessao.numeroContagem !== 1) return false;
  return (await itensSemContagem(sessao.contagemId, sessao.localCodigo)).length > 0;
}

export async function finalizarComLiberacao(input: { usuarioId: string; sessaoId: string; login: string; senha: string }): Promise<{ local: string; registros: number }> {
  const usuario = await usuarioAtivo(input.usuarioId);
  const sessao = await prisma.contagemLivreSessao.findUnique({ where: { id: input.sessaoId } });
  if (!sessao || sessao.usuarioId !== usuario.id) throw new ErroContagemLivre('Local não encontrado.', 'NAO_ENCONTRADA');
  const registros = await prisma.contagemLivreRegistro.count({ where: { sessaoId: sessao.id, zeradoPor: null } });
  if (sessao.finalizadaEm) return { local: sessao.local, registros };

  const gestor = await prisma.usuario.findUnique({ where: { login: input.login.trim() } });
  const valido = gestor && gestor.ativo && (await conferirHash(input.senha, gestor.senhaHash));
  if (!gestor || !valido || (gestor.role !== 'ADMIN' && gestor.role !== 'GESTOR')) {
    void registrarLog(usuario.id, 'LOCAL_ZERADO_SENHA_NEGADA', `Liberação para finalizar ${sessao.local} com itens sem contagem recusada (login "${input.login.trim()}").`, {
      contagemId: sessao.contagemId,
      localCodigo: sessao.localCodigo,
    });
    throw new ErroContagemLivre(
      !gestor || !valido ? 'Login ou senha do gestor não conferem.' : 'Esse login não pode liberar: precisa ser gestor ou administrador.',
      'LIBERACAO_RECUSADA'
    );
  }
  if (gestor.id === usuario.id) throw new ErroContagemLivre('Quem está contando não pode liberar o próprio local.', 'LIBERACAO_RECUSADA');

  const contagem = await prisma.contagemLivre.findUniqueOrThrow({ where: { id: sessao.contagemId } });
  const faltando = sessao.numeroContagem === 1 ? await itensSemContagem(sessao.contagemId, sessao.localCodigo) : [];
  const agora = new Date();
  // Tudo ou nada: local finalizado pela metade deixaria itens sem contagem.
  await prisma.$transaction([
    prisma.contagemLivreItemDono.createMany({
      data: faltando.map((e) => ({ chave: chaveItem(contagem.id, e.codigoProduto, sessao.localCodigo, e.empresaCodigo, 1), contagemId: contagem.id, usuarioId: usuario.id })),
      skipDuplicates: true,
    }),
    prisma.contagemLivreRegistro.createMany({
      data: faltando.map((e) => ({
        contagemId: contagem.id,
        sessaoId: sessao.id,
        numeroContagem: 1,
        empresaCodigo: e.empresaCodigo,
        codigoProduto: e.codigoProduto,
        descricao: e.descricao,
        unidade: e.unidade,
        localCodigo: sessao.localCodigo,
        local: sessao.local,
        quantidade: 0,
        usuarioId: usuario.id,
        iniciadoEm: agora,
        chaveUnica: contagem.travaDuplicada ? chaveItem(contagem.id, e.codigoProduto, sessao.localCodigo, e.empresaCodigo, 1) : null,
        zeradoPor: gestor.nome,
      })),
      skipDuplicates: true,
    }),
    prisma.contagemLivreSessao.update({ where: { id: sessao.id }, data: { finalizadaEm: agora } }),
  ]);
  esquecerRelatorio(contagem.id);
  void registrarLog(
    gestor.id,
    'LOCAL_ZERADO',
    `Liberou ${usuario.nome} a finalizar ${sessao.local} em "${contagem.nome}": ${faltando.length} ${faltando.length === 1 ? 'item sem contagem entrou' : 'itens sem contagem entraram'} como 0 (${nomePapel(gestor.role)}).`,
    { contagemId: contagem.id, localCodigo: sessao.localCodigo, sessaoId: sessao.id, contadorId: usuario.id, produtos: faltando.map((e) => e.codigoProduto) }
  );
  return { local: sessao.local, registros };
}

// "O que já contei": tudo desta pessoa na contagem, do mais recente pro mais
// antigo — com a quantidade que ELA digitou. O esperado nunca aparece.
export async function meusRegistros(usuarioId: string, contagemId: string): Promise<RegistroLivreDTO[]> {
  const usuario = await usuarioAtivo(usuarioId);
  const registros = await prisma.contagemLivreRegistro.findMany({
    where: { contagemId, usuarioId: usuario.id, zeradoPor: null },
    include: { sessao: { select: { finalizadaEm: true } } },
    orderBy: { registradoEm: 'desc' },
    take: 500,
  });
  return registros.map((r) => montarRegistro(r, r.sessao.finalizadaEm === null));
}

// ---------------------------------------------------------------------------
// Gestor: recontagem
// ---------------------------------------------------------------------------

export async function pedirRecontagem(input: {
  contagemId: string;
  itens: { codigoProduto: string; localCodigo: string; empresaCodigo: string }[];
  atribuidaParaId?: string | null;
  solicitadaPorId: string;
}): Promise<{ pedidas: number; trocadas: number; terceiras: number; ignoradas: string[]; avisos: string[] }> {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: input.contagemId } });
  if (!contagem || contagem.status !== 'ATIVA') {
    throw new ErroContagemLivre('Recontagem só pode ser pedida numa contagem ativa.');
  }
  if (input.itens.length === 0) throw new ErroContagemLivre('Escolha ao menos um item.');

  const ignoradas: string[] = [];
  let pedidas = 0;
  // Recontagem pendente que muda de mãos (pedido de 03/11: quem ia recontar
  // foi embora). Guarda de quem saiu, para o log e para o aviso abaixo.
  const trocadas: { de: string | null; localCodigo: string }[] = [];
  let terceiras = 0;
  for (const item of input.itens) {
    const [daCopia, primeiro, jaPedida, jaContou] = await Promise.all([
      prisma.contagemLivreEstoque.findFirst({
        where: { contagemId: contagem.id, codigoProduto: item.codigoProduto, localCodigo: item.localCodigo, empresaCodigo: item.empresaCodigo },
      }),
      prisma.contagemLivreRegistro.findFirst({
        where: { contagemId: contagem.id, codigoProduto: item.codigoProduto, localCodigo: item.localCodigo, empresaCodigo: item.empresaCodigo, numeroContagem: 1 },
      }),
      prisma.contagemLivreRecontagem.findUnique({
        where: {
          contagemId_codigoProduto_localCodigo_empresaCodigo: {
            contagemId: contagem.id,
            codigoProduto: item.codigoProduto,
            localCodigo: item.localCodigo,
            empresaCodigo: item.empresaCodigo,
          },
        },
      }),
      input.atribuidaParaId
        ? prisma.contagemLivreRegistro.findFirst({
            where: { contagemId: contagem.id, codigoProduto: item.codigoProduto, localCodigo: item.localCodigo, empresaCodigo: item.empresaCodigo, usuarioId: input.atribuidaParaId },
            select: { id: true },
          })
        : null,
    ]);
    const base = daCopia ?? primeiro;
    const rotulo = base ? `${base.descricao} (${base.local})` : `${item.codigoProduto} em ${item.localCodigo}`;
    if (!base) {
      ignoradas.push(`${rotulo}: não está na cópia nem foi contado.`);
      continue;
    }
    // A 2ª já feita abre a 3ª (#575). Depois da 3ª, acabou.
    if (jaPedida?.concluidaEm && jaPedida.numero >= 3) {
      ignoradas.push(`${rotulo}: já teve a 3ª contagem.`);
      continue;
    }
    if (jaContou) {
      ignoradas.push(`${rotulo}: quem reconta não pode ser quem já contou.`);
      continue;
    }
    const pedeTerceira = !!jaPedida?.concluidaEm;
    if (pedeTerceira) terceiras += 1;
    const novoDono = input.atribuidaParaId ?? null;
    if (jaPedida && !pedeTerceira && jaPedida.atribuidaParaId !== novoDono) {
      trocadas.push({ de: jaPedida.atribuidaParaId, localCodigo: item.localCodigo });
    }

    await prisma.contagemLivreRecontagem.upsert({
      where: {
        contagemId_codigoProduto_localCodigo_empresaCodigo: {
          contagemId: contagem.id,
          codigoProduto: item.codigoProduto,
          localCodigo: item.localCodigo,
          empresaCodigo: item.empresaCodigo,
        },
      },
      update: {
        atribuidaParaId: input.atribuidaParaId ?? null,
        solicitadaPorId: input.solicitadaPorId,
        solicitadaEm: new Date(),
        ...(pedeTerceira ? { numero: 3, concluidaEm: null } : {}),
      },
      create: {
        contagemId: contagem.id,
        empresaCodigo: item.empresaCodigo,
        codigoProduto: item.codigoProduto,
        descricao: base.descricao,
        unidade: base.unidade,
        localCodigo: item.localCodigo,
        local: base.local,
        solicitadaPorId: input.solicitadaPorId,
        atribuidaParaId: input.atribuidaParaId ?? null,
      },
    });
    pedidas += 1;
  }
  if (pedidas > 0) esquecerRelatorio(contagem.id);
  const avisos: string[] = [];
  if (pedidas > 0) {
    const ids = [...new Set([input.atribuidaParaId, ...trocadas.map((t) => t.de)].filter((id): id is string => !!id))];
    const nomes = new Map(
      (await prisma.usuario.findMany({ where: { id: { in: ids } }, select: { id: true, nome: true } })).map((u) => [u.id, u.nome])
    );
    const nomeDe = (id: string | null) => (id ? nomes.get(id) ?? 'outra pessoa' : 'qualquer colaborador');
    const para = input.atribuidaParaId ? nomeDe(input.atribuidaParaId) : null;
    const novas = pedidas - trocadas.length - terceiras;
    if (terceiras > 0) {
      void registrarLog(input.solicitadaPorId, 'RECONTAGEM_PEDIDA', `Pediu a 3ª contagem de ${terceiras} ${terceiras === 1 ? 'item' : 'itens'} em "${contagem.nome}"${para ? ` para ${para}` : ''}.`, {
        contagemId: contagem.id,
        itens: input.itens,
      });
    }
    if (novas > 0) {
      void registrarLog(input.solicitadaPorId, 'RECONTAGEM_PEDIDA', `Pediu recontagem de ${novas} ${novas === 1 ? 'item' : 'itens'} em "${contagem.nome}"${para ? ` para ${para}` : ''}.`, {
        contagemId: contagem.id,
        itens: input.itens,
      });
    }
    if (trocadas.length > 0) {
      const antes = [...new Set(trocadas.map((t) => nomeDe(t.de)))].join(', ');
      void registrarLog(
        input.solicitadaPorId,
        'RECONTAGEM_PEDIDA',
        `Trocou quem reconta ${trocadas.length} ${trocadas.length === 1 ? 'item' : 'itens'} em "${contagem.nome}": de ${antes} para ${nomeDe(input.atribuidaParaId ?? null)}.`,
        { contagemId: contagem.id, itens: input.itens, trocadas }
      );
      // Quem saiu pode ter deixado o local aberto na recontagem: enquanto
      // estiver aberto, ninguém mais entra nele.
      const presas = await prisma.contagemLivreSessao.findMany({
        where: {
          contagemId: contagem.id,
          numeroContagem: { gte: 2 },
          finalizadaEm: null,
          localCodigo: { in: [...new Set(trocadas.map((t) => t.localCodigo))] },
          ...(input.atribuidaParaId ? { usuarioId: { not: input.atribuidaParaId } } : {}),
        },
        include: { usuario: { select: { nome: true } } },
      });
      for (const s of presas) {
        avisos.push(`${s.usuario.nome} ainda está com ${s.local} aberto. Finalize em "Locais abertos agora" para a nova pessoa conseguir entrar.`);
      }
    }
  }
  return { pedidas, trocadas: trocadas.length, terceiras, ignoradas, avisos };
}

export async function cancelarRecontagem(input: {
  contagemId: string;
  codigoProduto: string;
  localCodigo: string;
  empresaCodigo: string;
}): Promise<void> {
  // Cancelar a 3ª volta para a 2ª, que já estava feita.
  await prisma.contagemLivreRecontagem.deleteMany({
    where: { ...input, concluidaEm: null, numero: 2 },
  });
  await prisma.contagemLivreRecontagem.updateMany({
    where: { ...input, concluidaEm: null, numero: 3 },
    data: { numero: 2, concluidaEm: new Date() },
  });
  esquecerRelatorio(input.contagemId);
}

// ---------------------------------------------------------------------------
// Relatório
// ---------------------------------------------------------------------------

export interface LinhaRelatorioLivre {
  chave: string;
  empresaCodigo: string;
  empresa: string;
  codigoProduto: string;
  descricao: string;
  unidade: string;
  localCodigo: string;
  local: string;
  // NAO_CONTADO = está na cópia e ninguém contou. Sai sem número de
  // propósito: quem decide o que ele significa é o gestor. `localFinalizado`
  // separa o "ninguém achou" (local já varrido) do "ainda não chegaram lá".
  situacao: 'CONTADO' | 'NAO_CONTADO';
  localFinalizado: boolean;
  foraDoLocal: boolean;
  // Onde a cópia diz que o produto está, quando ele foi achado fora.
  locaisNaCopia: string[];
  // Neste local da cópia: onde o produto foi achado fora do lugar. Só informa,
  // a quantidade fica na linha de lá (chamado #573).
  achadoEm: string[];
  // Gestores que liberaram, com a senha, o registro fora do local.
  liberadoPor: string[];
  // ESTOQUE = o saldo do produto (soma de todos os locais) não bate.
  // LOCAL = este local não bate, mas sobra e falta entre locais se anulam:
  // o estoque está certo, só no lugar errado.
  tipoDivergencia: 'ESTOQUE' | 'LOCAL' | null;
  // Contado − disponível do produto somando os locais contados.
  divergenciaProduto: number | null;
  // A que vale: a 2ª quando existe, senão a 1ª.
  quantidadeContada: number | null;
  quantidade1: number | null;
  quantidade2: number | null;
  quantidade3: number | null;
  quantidadeTotal: number;
  quantidadeReservada: number;
  quantidadeDisponivel: number;
  // Contada − disponível.
  quantidadeDivergente: number | null;
  usuario1: string | null;
  inicio1: string | null;
  fim1: string | null;
  usuario2: string | null;
  inicio2: string | null;
  fim2: string | null;
  usuario3: string | null;
  inicio3: string | null;
  fim3: string | null;
  custoUnitario: number | null;
  custoContagem: number | null;
  custoSistema: number | null;
  recontagem: 'NAO' | 'PENDENTE' | 'FEITA';
  // Qual contagem a `recontagem` acima descreve: 2 ou 3.
  recontagemNumero: number | null;
  // Quem tem a recontagem pendente; nulo = qualquer colaborador.
  recontagemPara: string | null;
  // Tem contagem acima do limite esperando o gestor: ainda não entrou aqui.
  aguardandoAutorizacao: boolean;
  // Gestor que liberou finalizar o local com este item sem contagem: entrou como 0.
  zeradoPor: string | null;
  // O que o gestor decidiu sobre este item durante a contagem, com a
  // justificativa que escreveu (vem dos Logs, chamado #715).
  ocorrencias: OcorrenciaGestor[];
  // Justificativa da divergência do PRODUTO, escrita no fim do inventário.
  justificativa: JustificativaDivergenciaDTO | null;
  fotos: { registroId: string; numeroContagem: number }[];
  // Movido pra quarentena pelo gestor: sai das divergências e da acuracidade.
  quarentena: { usuario: string; em: string; observacao: string | null } | null;
  // Os registros que compõem a linha — é por eles que o gestor exclui o item.
  registros: { id: string; numeroContagem: number; usuario: string; quantidade: number }[];
}

// Painel, TV e várias abas abertas na mesma contagem pediam o relatório cada
// um por conta própria — e o painel do ciclo também o monta, a cada 30 s.
// Num inventário grande ele chega a ~11 mil linhas. Agora quem pede dentro de
// 10 s recebe o mesmo, e pedidos simultâneos esperam a MESMA montagem.
//
// Registrar não limpa o cache: os números da equipe podem atrasar até 10 s
// no painel. Ação do gestor (quarentena, excluir, recontagem, locais
// ignorados, configuração) limpa, porque ele espera ver o resultado na hora.
// 15 s = o intervalo em que Visão geral e TV se atualizam: várias telas
// abertas montam no máximo um relatório a cada 15 s (medido em 20/10: 2 s de
// CPU por montagem com 14 mil linhas).
const CACHE_MS = 15_000;
type RegistroDoRelatorio = Awaited<ReturnType<typeof registrosDaContagem>>[number];
// `registros` fica só no servidor: o painel (dashboard) reaproveita, em vez
// de ler tudo de novo do banco. A rota manda só contagem + linhas.
type Relatorio = { contagem: ContagemLivreDTO; linhas: LinhaRelatorioLivre[]; registros: RegistroDoRelatorio[] };
const cacheRelatorioGz = new Map<string, { em: number; valor: Promise<unknown> }>();
const comprimir = promisify(gzip);

// Formatadores criados UMA vez. `localeCompare('pt-BR')` e `toLocale…()` com
// opções montam um formatador novo a cada chamada; com 14 mil linhas (e 84
// mil células de data no Excel) isso era a maior parte do tempo do relatório.
const ordemPtBr = new Intl.Collator('pt-BR', { numeric: true });
const ordemTexto = new Intl.Collator('pt-BR');
const diaSP = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });
const dataHoraSP = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium' });

// ---- Justificativas (chamado #715) ------------------------------------------

export interface OcorrenciaGestor {
  titulo: string;
  descricao: string;
  por: string;
  em: string;
}

export interface JustificativaDivergenciaDTO {
  texto: string;
  por: string;
  em: string;
}

const TITULO_OCORRENCIA: Record<string, string> = {
  ITEM_APAGADO: 'Contagem excluída',
  DIVERGENCIA_AUTORIZADA: 'Divergência autorizada',
  DIVERGENCIA_RECUSADA: 'Divergência recusada',
  FORA_DO_LOCAL_AUTORIZADO: 'Fora do local liberado',
  LOCAL_ZERADO: 'Zerado ao finalizar o local',
};

// Por produto|local. A exclusão só entra quando teve justificativa: a correção
// que o próprio contador faz enquanto o local está aberto não é decisão do gestor.
async function ocorrenciasDoGestor(contagemId: string): Promise<Map<string, OcorrenciaGestor[]>> {
  const logs = await prisma.logAcao.findMany({
    where: { acao: { in: Object.keys(TITULO_OCORRENCIA) }, detalhes: { path: ['contagemId'], equals: contagemId } },
    orderBy: { criadoEm: 'asc' },
  });
  const porItem = new Map<string, OcorrenciaGestor[]>();
  const anotar = (codigoProduto: unknown, localCodigo: unknown, o: OcorrenciaGestor) => {
    if (typeof codigoProduto !== 'string' || typeof localCodigo !== 'string') return;
    const k = `${codigoProduto}|${localCodigo}`;
    porItem.set(k, [...(porItem.get(k) ?? []), o]);
  };
  for (const log of logs) {
    const d = (log.detalhes ?? {}) as Record<string, unknown>;
    if (log.acao === 'ITEM_APAGADO' && !d.motivo) continue;
    const o = { titulo: TITULO_OCORRENCIA[log.acao], descricao: log.descricao, por: log.usuarioNome, em: log.criadoEm.toISOString() };
    if (log.acao === 'LOCAL_ZERADO') {
      for (const p of Array.isArray(d.produtos) ? d.produtos : []) anotar(p, d.localCodigo, o);
    } else {
      anotar(d.codigoProduto, d.localCodigo, o);
    }
  }
  return porItem;
}

// Vale mesmo com a contagem encerrada: a justificativa é feita no fim.
export async function salvarJustificativa(input: { contagemId: string; codigoProduto: string; empresaCodigo: string; texto: string; usuarioId: string }): Promise<JustificativaDivergenciaDTO | null> {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: input.contagemId } });
  if (!contagem) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  const usuario = await usuarioAtivo(input.usuarioId);
  const texto = input.texto.trim();
  const onde = { contagemId_codigoProduto_empresaCodigo: { contagemId: contagem.id, codigoProduto: input.codigoProduto, empresaCodigo: input.empresaCodigo } };
  const anterior = await prisma.contagemLivreJustificativa.findUnique({ where: onde });
  const produto =
    (await prisma.contagemLivreEstoque.findFirst({ where: { contagemId: contagem.id, codigoProduto: input.codigoProduto }, select: { descricao: true } }))?.descricao ??
    (await prisma.contagemLivreRegistro.findFirst({ where: { contagemId: contagem.id, codigoProduto: input.codigoProduto }, select: { descricao: true } }))?.descricao ??
    input.codigoProduto;

  if (!texto) {
    if (!anterior) return null;
    await prisma.contagemLivreJustificativa.delete({ where: onde });
    esquecerRelatorio(contagem.id);
    void registrarLog(usuario.id, 'DIVERGENCIA_JUSTIFICADA', `Apagou a justificativa de ${produto} em "${contagem.nome}". Era: ${anterior.texto}`, {
      contagemId: contagem.id,
      codigoProduto: input.codigoProduto,
      anterior: anterior.texto,
    });
    return null;
  }
  if (texto.length < 5) throw new ErroContagemLivre('Escreva a justificativa (mínimo 5 caracteres).');
  const salva = await prisma.contagemLivreJustificativa.upsert({
    where: onde,
    update: { texto, usuarioNome: usuario.nome, usuarioId: usuario.id, atualizadaEm: new Date() },
    create: { contagemId: contagem.id, codigoProduto: input.codigoProduto, empresaCodigo: input.empresaCodigo, texto, usuarioNome: usuario.nome, usuarioId: usuario.id },
  });
  esquecerRelatorio(contagem.id);
  void registrarLog(
    usuario.id,
    'DIVERGENCIA_JUSTIFICADA',
    `${anterior ? 'Trocou a justificativa' : 'Justificou a divergência'} de ${produto} em "${contagem.nome}": ${texto}${anterior ? ` (antes: ${anterior.texto})` : ''}`,
    { contagemId: contagem.id, codigoProduto: input.codigoProduto, texto, ...(anterior ? { anterior: anterior.texto } : {}) }
  );
  return { texto: salva.texto, por: salva.usuarioNome, em: salva.atualizadaEm.toISOString() };
}

function registrosDaContagem(contagemId: string) {
  return prisma.contagemLivreRegistro.findMany({
    where: { contagemId, aguardandoAutorizacao: false },
    include: { usuario: { select: { nome: true } } },
    orderBy: { registradoEm: 'asc' },
  });
}

// A cópia de estoque (dezenas de milhares de linhas) não muda durante a
// contagem: fica em memória e só é relida quando o número de linhas no banco
// muda (preparar de novo, ligar a quarentena). Guarda poucas contagens, as
// que estão sendo olhadas.
type LinhaEstoque = {
  empresaCodigo: string; codigoProduto: string; descricao: string; unidade: string;
  localCodigo: string; local: string; quantidadeTotal: number; quantidadeReservada: number; custoSemIcms: number | null;
};
const cacheEstoque = new Map<string, { total: number; linhas: LinhaEstoque[] }>();
const MAX_COPIAS_EM_MEMORIA = 3;

async function estoqueDaCopia(contagemId: string): Promise<LinhaEstoque[]> {
  const total = await prisma.contagemLivreEstoque.count({ where: { contagemId } });
  const guardado = cacheEstoque.get(contagemId);
  if (guardado && guardado.total === total) {
    // Usada agora: vai pro fim da fila de descarte.
    cacheEstoque.delete(contagemId);
    cacheEstoque.set(contagemId, guardado);
    return guardado.linhas;
  }
  const linhas = await prisma.contagemLivreEstoque.findMany({
    where: { contagemId },
    select: {
      empresaCodigo: true, codigoProduto: true, descricao: true, unidade: true,
      localCodigo: true, local: true, quantidadeTotal: true, quantidadeReservada: true, custoSemIcms: true,
    },
  });
  cacheEstoque.delete(contagemId);
  cacheEstoque.set(contagemId, { total, linhas });
  while (cacheEstoque.size > MAX_COPIAS_EM_MEMORIA) cacheEstoque.delete(cacheEstoque.keys().next().value!);
  return linhas;
}
const cacheRelatorio = new Map<string, { em: number; valor: Promise<Relatorio> }>();
const cacheDashboard = new Map<string, { em: number; valor: Promise<unknown> }>();

export function esquecerRelatorio(contagemId?: string) {
  if (contagemId) {
    cacheRelatorio.delete(contagemId);
    cacheDashboard.delete(contagemId);
    cacheRelatorioGz.delete(contagemId);
  } else {
    cacheRelatorio.clear();
    cacheDashboard.clear();
    cacheRelatorioGz.clear();
    cacheEstoque.clear();
  }
}

function lembrar<T>(cache: Map<string, { em: number; valor: Promise<unknown> }>, chave: string, montar: () => Promise<T>): Promise<T> {
  const guardado = cache.get(chave);
  if (guardado && Date.now() - guardado.em < CACHE_MS) return guardado.valor as Promise<T>;
  const valor = montar();
  cache.set(chave, { em: Date.now(), valor });
  // Erro não fica guardado: o próximo pedido tenta de novo.
  valor.catch(() => {
    if (cache.get(chave)?.valor === valor) cache.delete(chave);
  });
  return valor;
}

export function relatorioContagemLivre(contagemId: string): Promise<Relatorio> {
  return lembrar(cacheRelatorio, contagemId, () => montarRelatorio(contagemId));
}

// O relatório como a rota manda: JSON já comprimido, feito UMA vez por
// montagem. Antes cada pedido convertia os ~12 MB em texto e comprimia de
// novo, mesmo com o relatório no cache.
export function relatorioComprimido(contagemId: string): Promise<Buffer> {
  return lembrar(cacheRelatorioGz, contagemId, async () => {
    const { contagem, linhas } = await relatorioContagemLivre(contagemId);
    return comprimir(Buffer.from(JSON.stringify({ contagem, linhas })));
  });
}

async function montarRelatorio(contagemId: string): Promise<Relatorio> {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!contagem) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');

  const [estoqueTodo, registros, finalizadas, recontagens, quarentenas, ignorados, esperando, ocorrencias, justificativas] = await Promise.all([
    estoqueDaCopia(contagemId),
    registrosDaContagem(contagemId),
    prisma.contagemLivreSessao.findMany({
      where: { contagemId, numeroContagem: 1, finalizadaEm: { not: null } },
      select: { localCodigo: true },
      distinct: ['localCodigo'],
    }),
    prisma.contagemLivreRecontagem.findMany({ where: { contagemId }, include: { atribuidaPara: { select: { nome: true } } } }),
    prisma.contagemLivreQuarentena.findMany({ where: { contagemId }, include: { usuario: { select: { nome: true } } } }),
    codigosIgnorados(),
    prisma.contagemLivreRegistro.findMany({
      where: { contagemId, aguardandoAutorizacao: true },
      select: { codigoProduto: true, localCodigo: true, empresaCodigo: true },
    }),
    ocorrenciasDoGestor(contagemId),
    prisma.contagemLivreJustificativa.findMany({ where: { contagemId } }),
  ]);
  const justificativaDe = new Map(
    justificativas.map((j) => [`${j.codigoProduto}|${j.empresaCodigo}`, { texto: j.texto, por: j.usuarioNome, em: j.atualizadaEm.toISOString() }])
  );
  const aguardando = new Set(esperando.map((r) => `${r.codigoProduto}|${r.localCodigo}|${r.empresaCodigo}`));
  // Quarentena desligada: os itens dela (que só existem no retrato se a opção
  // já esteve ligada) não geram "não contado". O que foi contado lá continua.
  const estoque = estoqueTodo.filter((e) => quarentenaVisivel(contagem, e.local));

  const chaveDe = (p: string, l: string, e: string) => `${p}|${l}|${e}`;
  const porChave = new Map(estoque.map((e) => [chaveDe(e.codigoProduto, e.localCodigo, e.empresaCodigo), e]));
  const custoPorProduto = new Map<string, number>();
  const locaisDoProduto = new Map<string, Set<string>>();
  for (const e of estoque) {
    if (e.custoSemIcms !== null) custoPorProduto.set(`${e.codigoProduto}|${e.empresaCodigo}`, e.custoSemIcms);
    const locais = locaisDoProduto.get(e.codigoProduto) ?? new Set<string>();
    if (e.quantidadeTotal > 0) locais.add(e.local);
    locaisDoProduto.set(e.codigoProduto, locais);
  }

  // Item achado fora do lugar tem linha própria, no local em que foi bipado
  // (chamado #573). O local certo (o de maior saldo na cópia) só recebe o aviso
  // de onde ele foi achado e serve para fechar o saldo do produto, mais abaixo.
  const localCerto = new Map<string, { localCodigo: string; total: number }>();
  for (const e of estoque) {
    if (ignorados.has(e.localCodigo)) continue;
    const k = `${e.codigoProduto}|${e.empresaCodigo}`;
    const atual = localCerto.get(k);
    if (!atual || e.quantidadeTotal > atual.total) localCerto.set(k, { localCodigo: e.localCodigo, total: e.quantidadeTotal });
  }
  const achadoEm = new Map<string, Set<string>>();

  const porItem = new Map<string, { n1: typeof registros; n2: typeof registros; n3: typeof registros }>();
  for (const r of registros) {
    const k = chaveDe(r.codigoProduto, r.localCodigo, r.empresaCodigo);
    if (r.foraDoLocal) {
      const certo = localCerto.get(`${r.codigoProduto}|${r.empresaCodigo}`);
      if (certo && certo.localCodigo !== r.localCodigo) {
        const kCerto = chaveDe(r.codigoProduto, certo.localCodigo, r.empresaCodigo);
        achadoEm.set(kCerto, (achadoEm.get(kCerto) ?? new Set<string>()).add(r.local));
      }
    }
    const atual = porItem.get(k) ?? { n1: [], n2: [], n3: [] };
    (r.numeroContagem === 3 ? atual.n3 : r.numeroContagem === 2 ? atual.n2 : atual.n1).push(r);
    porItem.set(k, atual);
  }
  const recontagemDe = new Map(recontagens.map((r) => [chaveDe(r.codigoProduto, r.localCodigo, r.empresaCodigo), r]));
  const locaisFinalizados = new Set(finalizadas.map((f) => f.localCodigo));

  const quarentenaDe = new Map(quarentenas.map((q) => [chaveDe(q.codigoProduto, q.localCodigo, q.empresaCodigo), q]));

  const chaves = new Set<string>(porItem.keys());
  for (const e of estoque) {
    // Todo o estoque da cópia aparece desde a abertura, contado ou não.
    // Local ignorado nunca gera "não contado": ele não faz parte do estoque
    // usado. Saldo zero que ninguém achou está certo, e não aparece.
    if (e.quantidadeTotal > 0 && !ignorados.has(e.localCodigo)) {
      chaves.add(chaveDe(e.codigoProduto, e.localCodigo, e.empresaCodigo));
    }
  }
  for (const k of recontagemDe.keys()) chaves.add(k);

  const nomes = (lista: typeof registros) => [...new Set(lista.map((r) => r.usuario.nome))].join(', ') || null;
  const soma = (lista: typeof registros) =>
    lista.length ? Math.round(lista.reduce((t, r) => t + r.quantidade, 0) * 1000) / 1000 : null;
  const primeiro = (lista: typeof registros) =>
    lista.length ? new Date(Math.min(...lista.map((r) => r.iniciadoEm.getTime()))).toISOString() : null;
  const ultimo = (lista: typeof registros) =>
    lista.length ? new Date(Math.max(...lista.map((r) => r.registradoEm.getTime()))).toISOString() : null;
  const dinheiro = (v: number) => Math.round(v * 100) / 100;

  const linhas: LinhaRelatorioLivre[] = [];
  for (const k of chaves) {
    const [codigoProduto, localCodigo, empresaCodigo] = k.split('|');
    const naCopia = porChave.get(k);
    const item = porItem.get(k) ?? { n1: [], n2: [], n3: [] };
    const qualquer = item.n1[0] ?? item.n2[0] ?? item.n3[0];
    const rec = recontagemDe.get(k);
    const quar = quarentenaDe.get(k);

    const quantidade1 = soma(item.n1);
    const quantidade2 = soma(item.n2);
    const quantidade3 = soma(item.n3);
    // Vale a contagem mais recente.
    const quantidadeContada = quantidade3 ?? quantidade2 ?? quantidade1;
    const quantidadeTotal = naCopia?.quantidadeTotal ?? 0;
    const quantidadeReservada = naCopia?.quantidadeReservada ?? 0;
    const quantidadeDisponivel = Math.round((quantidadeTotal - quantidadeReservada) * 1000) / 1000;
    const custoUnitario = naCopia?.custoSemIcms ?? custoPorProduto.get(`${codigoProduto}|${empresaCodigo}`) ?? null;
    const foraDoLocal = [...item.n1, ...item.n2, ...item.n3].some((r) => r.foraDoLocal);
    const achados = [...(achadoEm.get(k) ?? [])].sort();

    linhas.push({
      chave: k,
      empresaCodigo,
      empresa: nomeEmpresa(empresaCodigo),
      codigoProduto,
      descricao: naCopia?.descricao ?? qualquer?.descricao ?? rec?.descricao ?? codigoProduto,
      unidade: naCopia?.unidade ?? qualquer?.unidade ?? rec?.unidade ?? '',
      localCodigo,
      local: naCopia?.local ?? qualquer?.local ?? rec?.local ?? localCodigo,
      situacao: quantidadeContada === null ? 'NAO_CONTADO' : 'CONTADO',
      localFinalizado: locaisFinalizados.has(localCodigo),
      foraDoLocal,
      locaisNaCopia: foraDoLocal ? [...(locaisDoProduto.get(codigoProduto) ?? [])].sort() : [],
      achadoEm: achados,
      liberadoPor: [...new Set([...item.n1, ...item.n2, ...item.n3].map((r) => r.foraDoLocalAutorizadoPor).filter((n): n is string => !!n))],
      tipoDivergencia: null,
      divergenciaProduto: null,
      quantidadeContada,
      quantidade1,
      quantidade2,
      quantidade3,
      quantidadeTotal,
      quantidadeReservada,
      quantidadeDisponivel,
      quantidadeDivergente:
        quantidadeContada === null ? null : Math.round((quantidadeContada - quantidadeDisponivel) * 1000) / 1000,
      usuario1: nomes(item.n1),
      inicio1: primeiro(item.n1),
      fim1: ultimo(item.n1),
      usuario2: nomes(item.n2),
      inicio2: primeiro(item.n2),
      fim2: ultimo(item.n2),
      usuario3: nomes(item.n3),
      inicio3: primeiro(item.n3),
      fim3: ultimo(item.n3),
      custoUnitario,
      custoContagem: custoUnitario === null || quantidadeContada === null ? null : dinheiro(quantidadeContada * custoUnitario),
      custoSistema: custoUnitario === null ? null : dinheiro(quantidadeTotal * custoUnitario),
      recontagem: !rec ? 'NAO' : rec.concluidaEm ? 'FEITA' : 'PENDENTE',
      recontagemNumero: rec?.numero ?? null,
      recontagemPara: rec && !rec.concluidaEm ? rec.atribuidaPara?.nome ?? null : null,
      aguardandoAutorizacao: aguardando.has(k),
      zeradoPor: [...item.n1, ...item.n2, ...item.n3].find((r) => r.zeradoPor)?.zeradoPor ?? null,
      ocorrencias: ocorrencias.get(`${codigoProduto}|${localCodigo}`) ?? [],
      justificativa: justificativaDe.get(`${codigoProduto}|${empresaCodigo}`) ?? null,
      fotos: [...item.n1, ...item.n2, ...item.n3]
        .filter((r) => r.fotoChave)
        .map((r) => ({ registroId: r.id, numeroContagem: r.numeroContagem })),
      quarentena: quar ? { usuario: quar.usuario.nome, em: quar.criadoEm.toISOString(), observacao: quar.observacao } : null,
      registros: [...item.n1, ...item.n2, ...item.n3].map((r) => ({
        id: r.id,
        numeroContagem: r.numeroContagem,
        usuario: r.usuario.nome,
        quantidade: r.quantidade,
      })),
    });
  }

  // Divergência de estoque é a do saldo do produto: a soma, em todos os
  // locais contados, do contado menos o disponível. O que não foi contado
  // vale pelo sistema (não entra na soma). Linha que diverge num produto
  // cuja soma dá zero é divergência de LOCAL.
  const somaProduto = new Map<string, number>();
  for (const l of linhas) {
    if (l.quantidadeDivergente === null || l.quarentena) continue;
    const k = `${l.codigoProduto}|${l.empresaCodigo}`;
    somaProduto.set(k, (somaProduto.get(k) ?? 0) + l.quantidadeDivergente);
  }
  // O achado fora do lugar não pode virar sobra só porque o local certo não
  // foi contado: se o local já foi finalizado, o saldo dele saiu de lá (falta,
  // ou divergência de local se bater); se ainda vai ser contado, espera.
  const linhaDe = new Map(linhas.map((l) => [l.chave, l]));
  const achadoFora = new Map<string, number>();
  for (const l of linhas) {
    if (!l.foraDoLocal || l.quantidadeContada === null || l.quarentena) continue;
    const k = `${l.codigoProduto}|${l.empresaCodigo}`;
    if (localCerto.get(k)?.localCodigo !== l.localCodigo) achadoFora.set(k, (achadoFora.get(k) ?? 0) + l.quantidadeContada);
  }
  for (const [k, achado] of achadoFora) {
    const certo = localCerto.get(k);
    if (!certo) continue;
    const [codigoProduto, empresaCodigo] = k.split('|');
    const linhaCerta = linhaDe.get(chaveDe(codigoProduto, certo.localCodigo, empresaCodigo));
    if (linhaCerta?.quantidadeContada != null || linhaCerta?.quarentena) continue;
    const ajuste = locaisFinalizados.has(certo.localCodigo) ? -(linhaCerta?.quantidadeDisponivel ?? 0) : -achado;
    somaProduto.set(k, (somaProduto.get(k) ?? 0) + ajuste);
  }
  for (const l of linhas) {
    if (l.quantidadeDivergente === null || l.quarentena) continue;
    const soma = Math.round((somaProduto.get(`${l.codigoProduto}|${l.empresaCodigo}`) ?? 0) * 1000) / 1000;
    l.divergenciaProduto = soma;
    if (l.quantidadeDivergente !== 0) l.tipoDivergencia = soma !== 0 ? 'ESTOQUE' : 'LOCAL';
  }

  linhas.sort(
    (a, b) =>
      ordemPtBr.compare(a.local, b.local) ||
      ordemTexto.compare(a.descricao, b.descricao)
  );
  return { contagem: montarContagem(contagem), linhas, registros };
}

const formatoHora = (iso: string | null) =>
  iso ? dataHoraSP.format(new Date(iso)) : '';

export async function gerarRelatorioXlsx(contagemId: string): Promise<{ buffer: ExcelJS.Buffer; nomeArquivo: string }> {
  const { contagem, linhas } = await montarRelatorio(contagemId);
  return montarPlanilhaRelatorio(contagem, linhas);
}

// Separada da consulta pra dar pra gerar a planilha a partir de linhas
// prontas (teste do layout sem banco nem Sankhya).
export async function montarPlanilhaRelatorio(
  contagem: { nome: string; rotuloCopia: string; empresas: { nome: string }[] },
  linhas: LinhaRelatorioLivre[]
): Promise<{ buffer: ExcelJS.Buffer; nomeArquivo: string }> {
  const workbook = new ExcelJS.Workbook();
  // As colunas de valor são fórmulas: o Excel recalcula tudo ao abrir, em vez
  // de confiar só no resultado guardado (que o ExcelJS omite quando é 0).
  workbook.calcProperties.fullCalcOnLoad = true;
  const planilha = workbook.addWorksheet('Contagem');

  planilha.addRow([contagem.nome]).font = { bold: true, size: 14 };
  planilha.addRow([contagem.rotuloCopia]);
  planilha.addRow([`Lojas: ${contagem.empresas.map((e) => e.nome).join(', ')}`]);
  planilha.addRow([`Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`]);
  planilha.addRow([]);

  // Ordem e nomes das colunas no modelo pedido pela operação (chamado #751,
  // planilha "CONTAGEM-RUA-1 - SUGESTÃO DE MODELO" do Delorme): custo e
  // estoque primeiro, depois o valor em R$ de cada quantidade, contado,
  // divergência, quem contou e, por último, o detalhe de local/liberações.
  //
  // As colunas de valor (VLR ...) e o disponível são FÓRMULAS (custo ×
  // quantidade), como no modelo: quem corrige um número na planilha vê o
  // valor acompanhar. O resultado vai junto, pra quem abre sem recalcular.
  // Sem custo, ou item não contado, a célula fica vazia em vez de um 0 que
  // pareceria um valor apurado.
  type Valor = ExcelJS.CellValue;
  const formula = (expressao: string, resultado: number | null): Valor =>
    resultado === null ? null : { formula: expressao, result: Math.round(resultado * 100) / 100 };
  const DINHEIRO = '#,##0.00';
  const QTD = '#,##0.###';

  const colunas: { titulo: string; largura: number; valor: (l: LinhaRelatorioLivre, r: number) => Valor; numero?: string; total?: boolean }[] = [
    { titulo: 'CODPROD', largura: 11, valor: (l) => Number(l.codigoProduto) || l.codigoProduto },
    { titulo: 'DESCPROD', largura: 60, valor: (l) => l.descricao },
    { titulo: 'Custo Unitário Médio s/ ICMS', largura: 14, valor: (l) => l.custoUnitario, numero: DINHEIRO },
    { titulo: 'ESTOQUE TOTAL', largura: 12, valor: (l) => l.quantidadeTotal, numero: DINHEIRO },
    { titulo: 'ESTOQUE RESERVADO', largura: 12, valor: (l) => l.quantidadeReservada, numero: DINHEIRO },
    { titulo: 'ESTOQUE DISPONÍVEL', largura: 12, valor: (l, r) => formula(`D${r}-E${r}`, l.quantidadeDisponivel), numero: DINHEIRO },
    { titulo: 'VLR ESTOQUE TOTAL', largura: 13, valor: (l, r) => formula(`C${r}*D${r}`, l.custoUnitario === null ? null : l.custoUnitario * l.quantidadeTotal), numero: DINHEIRO, total: true },
    { titulo: 'VLR ESTOQUE RESERVADO', largura: 13, valor: (l, r) => formula(`C${r}*E${r}`, l.custoUnitario === null ? null : l.custoUnitario * l.quantidadeReservada), numero: DINHEIRO, total: true },
    { titulo: 'VLR ESTOQUE DISPONÍVEL', largura: 13, valor: (l, r) => formula(`C${r}*F${r}`, l.custoUnitario === null ? null : l.custoUnitario * l.quantidadeDisponivel), numero: DINHEIRO, total: true },
    { titulo: 'TOTAL ESTOQUE CONTADO', largura: 12, valor: (l) => l.quantidadeContada, numero: DINHEIRO },
    { titulo: 'VLR TOTAL CONTADO', largura: 13, valor: (l, r) => formula(`C${r}*J${r}`, l.custoUnitario === null || l.quantidadeContada === null ? null : l.custoUnitario * l.quantidadeContada), numero: DINHEIRO, total: true },
    { titulo: 'TOTAL QUANT DIVERGENTE', largura: 12, valor: (l) => l.quantidadeDivergente, numero: DINHEIRO },
    { titulo: 'VLR TOTAL DIVERGENTE', largura: 13, valor: (l, r) => formula(`C${r}*L${r}`, l.custoUnitario === null || l.quantidadeDivergente === null ? null : l.custoUnitario * l.quantidadeDivergente), numero: DINHEIRO, total: true },
    { titulo: 'SITUAÇÃO', largura: 13, valor: (l) => (l.situacao === 'CONTADO' ? 'Contado' : 'Não contado') },
    { titulo: 'RECONTAGEM', largura: 13, valor: (l) => `${l.recontagem !== 'NAO' && l.recontagemNumero === 3 ? '3ª ' : ''}${({ NAO: '', PENDENTE: 'Pendente', FEITA: 'Feita' })[l.recontagem]}` },
    { titulo: '1º usuário que contou', largura: 18, valor: (l) => l.usuario1 },
    { titulo: 'Qtd. 1ª contagem', largura: 11, valor: (l) => l.quantidade1, numero: QTD },
    { titulo: '2º usuário que contou', largura: 18, valor: (l) => l.usuario2 },
    { titulo: 'Qtd. 2ª contagem', largura: 11, valor: (l) => l.quantidade2, numero: QTD },
    { titulo: '3º usuário que contou', largura: 18, valor: (l) => l.usuario3 },
    { titulo: 'Qtd. 3ª contagem', largura: 11, valor: (l) => l.quantidade3, numero: QTD },
    { titulo: 'Loja', largura: 11, valor: (l) => l.empresa },
    { titulo: 'CODLOCAL', largura: 11, valor: (l) => Number(l.localCodigo) || l.localCodigo },
    { titulo: 'DESCLOCAL', largura: 32, valor: (l) => l.local },
    { titulo: 'Tipo de divergência', largura: 14, valor: (l) => (l.tipoDivergencia === 'ESTOQUE' ? 'Estoque' : l.tipoDivergencia === 'LOCAL' ? 'Local' : '') },
    { titulo: 'Fora do local', largura: 10, valor: (l) => (l.foraDoLocal ? 'Sim' : 'Não') },
    { titulo: 'Início 1ª contagem', largura: 19, valor: (l) => formatoHora(l.inicio1) },
    { titulo: 'Fim 1ª contagem', largura: 19, valor: (l) => formatoHora(l.fim1) },
    { titulo: 'Início 2ª contagem', largura: 19, valor: (l) => formatoHora(l.inicio2) },
    { titulo: 'Fim 2ª contagem', largura: 19, valor: (l) => formatoHora(l.fim2) },
    { titulo: 'Início 3ª contagem', largura: 19, valor: (l) => formatoHora(l.inicio3) },
    { titulo: 'Fim 3ª contagem', largura: 19, valor: (l) => formatoHora(l.fim3) },
    { titulo: 'Local na cópia', largura: 32, valor: (l) => l.locaisNaCopia.join(' · ') },
    { titulo: 'Achado em', largura: 32, valor: (l) => l.achadoEm.join(' · ') },
    { titulo: 'Fora do local liberado por', largura: 22, valor: (l) => l.liberadoPor.join(', ') },
    { titulo: 'Zerado ao finalizar, liberado por', largura: 22, valor: (l) => l.zeradoPor ?? '' },
    { titulo: 'Quarentena', largura: 26, valor: (l) => (l.quarentena ? `${l.quarentena.usuario} · ${formatoHora(l.quarentena.em)}` : '') },
    // Fora do modelo (que é anterior ao chamado #715): ficam no fim pra não
    // perder a justificativa e as decisões do gestor.
    { titulo: 'Justificativa da divergência', largura: 40, valor: (l) => (l.justificativa ? `${l.justificativa.texto} (${l.justificativa.por})` : '') },
    { titulo: 'Decisões do gestor', largura: 50, valor: (l) => l.ocorrencias.map((o) => `${o.titulo}: ${o.descricao}`).join(' | ') },
  ];

  const cabecalho = planilha.addRow(colunas.map((c) => c.titulo));
  cabecalho.font = { bold: true };
  cabecalho.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  cabecalho.height = 56;
  cabecalho.eachCell((celula) => {
    celula.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
  });
  const linhaCabecalho = cabecalho.number;

  for (const l of linhas) {
    const r = planilha.rowCount + 1;
    const linha = planilha.addRow(colunas.map((c) => c.valor(l, r)));
    colunas.forEach((c, i) => {
      if (c.numero) linha.getCell(i + 1).numFmt = c.numero;
    });
    if (l.situacao === 'NAO_CONTADO') linha.font = { color: { argb: 'FF8A8F8E' } };
  }
  const primeira = linhaCabecalho + 1;
  const ultima = planilha.rowCount;

  colunas.forEach((c, i) => {
    planilha.getColumn(i + 1).width = c.largura;
  });
  planilha.views = [{ state: 'frozen', ySplit: linhaCabecalho, xSplit: 2 }];
  planilha.autoFilter = { from: { row: linhaCabecalho, column: 1 }, to: { row: linhaCabecalho, column: colunas.length } };

  // Totais em R$ no rodapé — é a linha que a diretoria lê primeiro. SOMA das
  // colunas de valor, com o resultado já calculado.
  const rodape = planilha.addRow([]);
  rodape.getCell(2).value = 'TOTAL';
  colunas.forEach((c, i) => {
    if (!c.total) return;
    const letra = planilha.getColumn(i + 1).letter;
    const soma = linhas.reduce((t, l, k) => {
      const v = c.valor(l, primeira + k);
      return t + (v && typeof v === 'object' && 'result' in v ? Number(v.result) || 0 : 0);
    }, 0);
    const celula = rodape.getCell(i + 1);
    celula.value = { formula: linhas.length ? `SUM(${letra}${primeira}:${letra}${ultima})` : '0', result: Math.round(soma * 100) / 100 };
    celula.numFmt = c.numero ?? DINHEIRO;
  });
  rodape.font = { bold: true };

  const seguro = contagem.nome.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '-').replace(/-+/g, '-');
  return { buffer: await workbook.xlsx.writeBuffer(), nomeArquivo: `${seguro || 'contagem'}.xlsx` };
}

export async function fotoDoRegistro(registroId: string) {
  const registro = await prisma.contagemLivreRegistro.findUnique({ where: { id: registroId }, select: { fotoChave: true } });
  if (!registro?.fotoChave) return null;
  return obterFotoStream(registro.fotoChave);
}

// ---------------------------------------------------------------------------
// Quarentena
// ---------------------------------------------------------------------------

// O gestor tira um item divergente da divergência mandando-o pra quarentena.
// Só vale pra item CONTADO e DIVERGENTE; os números do momento ficam
// gravados, porque o relatório de quarentena tem que sobreviver à contagem.
export async function moverParaQuarentena(input: {
  contagemId: string;
  itens: { codigoProduto: string; localCodigo: string; empresaCodigo: string }[];
  usuarioId: string;
  observacao?: string;
}): Promise<{ movidos: number; ignorados: string[] }> {
  // Fresco, nunca do cache: conferir se o item já está em quarentena com um
  // dado de 10 s atrás deixaria mover o mesmo item duas vezes.
  const { contagem, linhas } = await montarRelatorio(input.contagemId);
  const porChave = new Map(linhas.map((l) => [l.chave, l]));
  const ignorados: string[] = [];
  const movidos: LinhaRelatorioLivre[] = [];

  for (const item of input.itens) {
    const l = porChave.get(`${item.codigoProduto}|${item.localCodigo}|${item.empresaCodigo}`);
    if (!l) {
      ignorados.push(`${item.codigoProduto} em ${item.localCodigo}: não está no relatório.`);
      continue;
    }
    if (l.quarentena) {
      ignorados.push(`${l.descricao}: já está em quarentena.`);
      continue;
    }
    if (l.situacao !== 'CONTADO' || l.quantidadeContada === null || !l.quantidadeDivergente) {
      ignorados.push(`${l.descricao}: só item contado e divergente vai pra quarentena.`);
      continue;
    }
    await prisma.contagemLivreQuarentena.create({
      data: {
        contagemId: contagem.id,
        contagemNome: contagem.nome,
        empresaCodigo: l.empresaCodigo,
        codigoProduto: l.codigoProduto,
        descricao: l.descricao,
        unidade: l.unidade,
        localCodigo: l.localCodigo,
        local: l.local,
        quantidadeContada: l.quantidadeContada,
        quantidadeDisponivel: l.quantidadeDisponivel,
        quantidadeDivergente: l.quantidadeDivergente,
        custoUnitario: l.custoUnitario,
        observacao: input.observacao?.trim() || null,
        usuarioId: input.usuarioId,
      },
    });
    movidos.push(l);
  }

  if (movidos.length > 0) esquecerRelatorio(contagem.id);
  if (movidos.length > 0) {
    void registrarLog(
      input.usuarioId,
      'QUARENTENA',
      movidos.length === 1
        ? `Moveu para quarentena ${movidos[0].descricao} (${movidos[0].local}), divergência ${movidos[0].quantidadeDivergente}.`
        : `Moveu ${movidos.length} itens divergentes para quarentena em "${contagem.nome}".`,
      { contagemId: contagem.id, itens: movidos.map((m) => ({ codigoProduto: m.codigoProduto, localCodigo: m.localCodigo, divergente: m.quantidadeDivergente })) }
    );
  }
  return { movidos: movidos.length, ignorados };
}

export interface ItemQuarentenaDTO {
  id: string;
  contagemId: string | null;
  contagemNome: string;
  usuario: string;
  em: string;
  codigoProduto: string;
  descricao: string;
  unidade: string;
  localCodigo: string;
  local: string;
  empresa: string;
  quantidadeContada: number;
  quantidadeDisponivel: number;
  quantidadeDivergente: number;
  custoUnitario: number | null;
  valorDivergente: number | null;
  observacao: string | null;
}

export async function listarQuarentena(filtro: { de?: Date; ate?: Date; contagemId?: string }): Promise<ItemQuarentenaDTO[]> {
  const itens = await prisma.contagemLivreQuarentena.findMany({
    where: {
      ...(filtro.contagemId ? { contagemId: filtro.contagemId } : {}),
      ...(filtro.de || filtro.ate ? { criadoEm: { ...(filtro.de ? { gte: filtro.de } : {}), ...(filtro.ate ? { lte: filtro.ate } : {}) } } : {}),
    },
    include: { usuario: { select: { nome: true } } },
    orderBy: { criadoEm: 'desc' },
  });
  return itens.map((q) => ({
    id: q.id,
    contagemId: q.contagemId,
    contagemNome: q.contagemNome,
    usuario: q.usuario.nome,
    em: q.criadoEm.toISOString(),
    codigoProduto: q.codigoProduto,
    descricao: q.descricao,
    unidade: q.unidade,
    localCodigo: q.localCodigo,
    local: q.local,
    empresa: nomeEmpresa(q.empresaCodigo),
    quantidadeContada: q.quantidadeContada,
    quantidadeDisponivel: q.quantidadeDisponivel,
    quantidadeDivergente: q.quantidadeDivergente,
    custoUnitario: q.custoUnitario,
    valorDivergente: q.custoUnitario === null ? null : Math.round(Math.abs(q.quantidadeDivergente) * q.custoUnitario * 100) / 100,
    observacao: q.observacao,
  }));
}

// O relatório pedido: usuário, data e hora, CODPROD, DESCPROD, quantidade
// divergente e quantidade contada — nessa ordem, e depois o contexto.
export async function gerarQuarentenaXlsx(filtro: { de?: Date; ate?: Date; contagemId?: string }) {
  const itens = await listarQuarentena(filtro);
  const workbook = new ExcelJS.Workbook();
  const planilha = workbook.addWorksheet('Quarentena');
  planilha.addRow(['Itens movidos para quarentena']).font = { bold: true, size: 14 };
  planilha.addRow([`Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`]);
  planilha.addRow([]);
  const colunas: [string, number, (q: ItemQuarentenaDTO) => string | number | null, string?][] = [
    ['Usuário', 18, (q) => q.usuario],
    ['Data e hora', 19, (q) => formatoHora(q.em)],
    ['CODPROD', 11, (q) => Number(q.codigoProduto) || q.codigoProduto],
    ['DESCPROD', 44, (q) => q.descricao],
    ['Quantidade Divergente', 13, (q) => q.quantidadeDivergente, '#,##0.###;[Red]-#,##0.###'],
    ['Quantidade Contada', 12, (q) => q.quantidadeContada, '#,##0.###'],
    ['Quantidade Disponível', 12, (q) => q.quantidadeDisponivel, '#,##0.###'],
    ['CODLOCAL', 11, (q) => Number(q.localCodigo) || q.localCodigo],
    ['DESCLOCAL', 30, (q) => q.local],
    ['Custo Unitário s/ ICMS', 14, (q) => q.custoUnitario, 'R$ #,##0.00'],
    ['Valor da Divergência', 15, (q) => q.valorDivergente, 'R$ #,##0.00'],
    ['Contagem', 24, (q) => q.contagemNome],
    ['Loja', 11, (q) => q.empresa],
    ['Observação', 30, (q) => q.observacao],
  ];
  const cab = planilha.addRow(colunas.map((c) => c[0]));
  cab.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  cab.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E3D' } }; });
  for (const q of itens) {
    const linha = planilha.addRow(colunas.map((c) => c[2](q)));
    colunas.forEach((c, i) => { if (c[3]) linha.getCell(i + 1).numFmt = c[3]; });
  }
  colunas.forEach((c, i) => { planilha.getColumn(i + 1).width = c[1]; });
  planilha.views = [{ state: 'frozen', ySplit: cab.number }];
  return workbook.xlsx.writeBuffer();
}

// ---------------------------------------------------------------------------
// Painel do ciclo (Visão geral e modo TV)
// ---------------------------------------------------------------------------
//
// Cada contagem é um ciclo. A acuracidade é sobre o ESTOQUE INTEIRO do ciclo
// (o retrato da cópia, sem os locais ignorados): o que já foi contado vale
// pelo resultado, e o que ainda não foi vale pelo estoque do sistema — ou
// seja, conta como certo. Ela começa em 100% e cai conforme as divergências
// aparecem, até o estoque todo ser contado. Item em quarentena sai da conta.
//
// O formato é o mesmo DashboardContagem que o modo TV já desenha, pra os
// gráficos e o mapa do armazém continuarem os mesmos.

export function dashboardContagemLivre(contagemId: string) {
  return lembrar(cacheDashboard, contagemId, () => montarDashboard(contagemId));
}

async function montarDashboard(contagemId: string) {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: contagemId } });
  if (!contagem) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');

  // A cópia vem da memória e os registros, do relatório já montado: o
  // painel não relê o banco inteiro a cada 15 s.
  const [{ linhas, registros }, copia, ignorados, sessoesAbertas, outras] = await Promise.all([
    relatorioContagemLivre(contagemId),
    estoqueDaCopia(contagemId),
    codigosIgnorados(),
    prisma.contagemLivreSessao.findMany({ where: { contagemId, finalizadaEm: null }, select: { localCodigo: true, usuarioId: true } }),
    prisma.contagemLivre.findMany({ where: { status: 'ATIVA', id: { not: contagemId } }, orderBy: { criadaEm: 'desc' } }),
  ]);
  const estoqueTodo = copia.filter((e) => e.quantidadeTotal > 0);

  const estoque = estoqueTodo.filter((e) => quarentenaVisivel(contagem, e.local));
  const chave = (p: string, l: string, e: string) => `${p}|${l}|${e}`;
  const linhaDe = new Map(linhas.map((l) => [l.chave, l]));
  const universo = estoque.filter((e) => !ignorados.has(e.localCodigo));
  const locaisAbertos = new Set(sessoesAbertas.map((s) => s.localCodigo));

  let contados = 0;
  let divergencias = 0;
  let quarentena = 0;
  let semCusto = 0;
  let valorTotal = 0;
  let valorCerto = 0;
  let valorContado = 0;
  let valorAContar = 0;
  let divergenciaAbs = 0;
  let sobraV = 0;
  let faltaV = 0;
  const faltas = { skus: 0, quantidade: 0, custo: 0 };
  const sobras = { skus: 0, quantidade: 0, custo: 0 };
  const reservados = { itens: 0, quantidade: 0, valor: 0 };
  // Diferença com sinal (falta < 0, sobra > 0): o painel colore e soma.
  type Top = { codigoProduto: string; descricao: string; local: string; unidade: string; diferenca: number };
  const topFin: (Top & { valor: number })[] = [];
  const topFis: (Top & { quantidade: number })[] = [];
  type Bloco = { total: number; contados: number; emAndamento: number; divergencias: number };
  const ruas = new Map<string, Bloco & { predios: Map<string, Bloco> }>();
  const novo = (): Bloco => ({ total: 0, contados: 0, emAndamento: 0, divergencias: 0 });
  // Progresso por rua e área (#576): endereço novo e antigo em grupos separados.
  type LocalDoGrupo = { localCodigo: string; local: string; total: number; contados: number };
  const grupos = new Map<string, Bloco & GrupoLocal & { valorPendente: number; predios: Map<string, Bloco>; porLocal: Map<string, LocalDoGrupo> }>();
  // Valor e sobra/falta são do PRODUTO (a soma dos locais), contados uma vez
  // só, mesmo que ele divirja em vários locais.
  const produtosSomados = new Set<string>();
  const somarProduto = (l: LinhaRelatorioLivre, custo: number, local: string) => {
    const k = `${l.codigoProduto}|${l.empresaCodigo}`;
    if (produtosSomados.has(k) || l.divergenciaProduto === null) return;
    produtosSomados.add(k);
    const d = l.divergenciaProduto;
    const v = Math.abs(d) * custo;
    divergenciaAbs += v;
    if (d < 0) { faltas.skus += 1; faltas.quantidade += -d; faltas.custo += v; faltaV += v; }
    else { sobras.skus += 1; sobras.quantidade += d; sobras.custo += v; sobraV += v; }
    const top = { codigoProduto: l.codigoProduto, descricao: l.descricao, local, unidade: l.unidade, diferenca: d };
    topFin.push({ ...top, valor: v });
    topFis.push({ ...top, quantidade: Math.abs(d) });
  };

  for (const e of universo) {
    const l = linhaDe.get(chave(e.codigoProduto, e.localCodigo, e.empresaCodigo));
    const custo = e.custoSemIcms ?? 0;
    if (e.custoSemIcms === null) semCusto += 1;
    if (e.quantidadeReservada > 0) {
      reservados.itens += 1;
      reservados.quantidade += e.quantidadeReservada;
      reservados.valor += e.quantidadeReservada * custo;
    }
    const emQuarentena = Boolean(l?.quarentena);
    const contado = l?.situacao === 'CONTADO';
    // Só a divergência de ESTOQUE (saldo do produto) conta aqui; a de local
    // está certa no total e aparece à parte.
    const divergente = contado && !emQuarentena && l!.tipoDivergencia === 'ESTOQUE';
    const valorItem = e.quantidadeTotal * custo;

    if (emQuarentena) quarentena += 1;
    else {
      valorTotal += valorItem;
      if (!divergente) valorCerto += valorItem;
    }
    if (contado) {
      contados += 1;
      valorContado += (l!.quantidadeContada ?? 0) * custo;
    } else {
      valorAContar += valorItem;
    }
    if (divergente) {
      divergencias += 1;
      somarProduto(l!, custo, e.local);
    }

    const { rua, predio } = parsearLocalizacao(e.local);
    const r = ruas.get(rua ?? '') ?? { ...novo(), predios: new Map<string, Bloco>() };
    const pb = r.predios.get(predio ?? '') ?? novo();
    for (const b of [r, pb]) {
      b.total += 1;
      if (contado) b.contados += 1;
      else if (locaisAbertos.has(e.localCodigo)) b.emAndamento += 1;
      if (divergente) b.divergencias += 1;
    }
    r.predios.set(predio ?? '', pb);
    ruas.set(rua ?? '', r);

    const onde = grupoDoLocal(e.localCodigo, e.local);
    const g = grupos.get(onde.id) ?? { ...onde, ...novo(), valorPendente: 0, predios: new Map<string, Bloco>(), porLocal: new Map<string, LocalDoGrupo>() };
    const gp = g.predios.get(predio ?? '') ?? novo();
    const gl = g.porLocal.get(e.localCodigo) ?? { localCodigo: e.localCodigo, local: e.local, total: 0, contados: 0 };
    for (const b of [g, gp]) {
      b.total += 1;
      if (contado) b.contados += 1;
      else if (locaisAbertos.has(e.localCodigo)) b.emAndamento += 1;
      if (divergente) b.divergencias += 1;
    }
    gl.total += 1;
    if (contado) gl.contados += 1;
    else g.valorPendente += valorItem;
    g.predios.set(predio ?? '', gp);
    g.porLocal.set(e.localCodigo, gl);
    grupos.set(onde.id, g);
  }

  // Truncado em duas casas, nunca arredondado: 2 divergências em 11 mil itens
  // arredondavam pra "100%", e 100% só pode aparecer quando não há nenhuma.
  const truncar = (v: number) => Math.floor(v * 10000) / 100;
  // Produto achado que a cópia não tem em lugar nenhum: é sobra de estoque,
  // e entra igual nas divergências e na acuracidade.
  const noUniverso = new Set(universo.map((e) => chave(e.codigoProduto, e.localCodigo, e.empresaCodigo)));
  let foraDaCopia = 0;
  for (const l of linhas) {
    if (noUniverso.has(l.chave) || ignorados.has(l.localCodigo) || l.tipoDivergencia !== 'ESTOQUE') continue;
    foraDaCopia += 1;
    divergencias += 1;
    somarProduto(l, l.custoUnitario ?? 0, l.local);
  }
  const base = universo.length + foraDaCopia - quarentena;
  const acuraciaFisica = base > 0 ? truncar((base - divergencias) / base) : 100;
  const acuraciaFinanceira = valorTotal > 0 ? truncar(valorCerto / valorTotal) : 100;
  const numerico = (a: string, b: string) => ordemPtBr.compare(a, b);

  // Ranking e produção por dia saem dos registros de 1ª contagem.
  const porUsuario = new Map<string, { nome: string; contados: number; divergencias: number }>();
  const porDia = new Map<string, { contados: number; divergencias: number }>();
  for (const r of registros) {
    if (r.numeroContagem !== 1) continue;
    const l = linhaDe.get(chave(r.codigoProduto, r.localCodigo, r.empresaCodigo));
    const div = l?.tipoDivergencia === 'ESTOQUE';
    const u = porUsuario.get(r.usuarioId) ?? { nome: r.usuario.nome, contados: 0, divergencias: 0 };
    u.contados += 1;
    if (div) u.divergencias += 1;
    porUsuario.set(r.usuarioId, u);
    const dia = diaSP.format(r.registradoEm);
    const d = porDia.get(dia) ?? { contados: 0, divergencias: 0 };
    d.contados += 1;
    if (div) d.divergencias += 1;
    porDia.set(dia, d);
  }

  const mapa = [...ruas.entries()]
    .sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : numerico(a[0], b[0])))
    .map(([rua, r]) => ({
      rua: rua || null,
      total: r.total,
      contados: r.contados,
      pendentes: r.total - r.contados,
      emAndamento: r.emAndamento,
      divergencias: r.divergencias,
      predios: [...r.predios.entries()]
        .sort((a, b) => numerico(a[0], b[0]))
        .map(([predio, p]) => ({ predio: predio || null, total: p.total, contados: p.contados, emAndamento: p.emAndamento, divergencias: p.divergencias })),
    }));

  // No cartão aberto, os locais que faltam: os que têm mais itens primeiro. A
  // lista é cortada para o painel continuar leve, atualizando a cada 15 s.
  const LOCAIS_FALTANDO = 40;
  const ordemTipo = { RUA: 0, AREA: 1, ANTIGO: 2 };
  const progressoLocais = [...grupos.values()]
    .sort(
      (a, b) =>
        ordemTipo[a.tipo] - ordemTipo[b.tipo] ||
        (a.rua ?? Number.MAX_SAFE_INTEGER) - (b.rua ?? Number.MAX_SAFE_INTEGER) ||
        ordemPtBr.compare(a.titulo, b.titulo)
    )
    .map((g) => {
      const locaisDoGrupo = [...g.porLocal.values()];
      const faltando = locaisDoGrupo.filter((l) => l.contados < l.total).sort((a, b) => b.total - b.contados - (a.total - a.contados) || ordemPtBr.compare(a.local, b.local));
      return {
        id: g.id,
        titulo: g.titulo,
        tipo: g.tipo,
        rua: g.rua,
        total: g.total,
        contados: g.contados,
        emAndamento: g.emAndamento,
        divergencias: g.divergencias,
        valorPendente: Math.round(g.valorPendente * 100) / 100,
        locais: locaisDoGrupo.length,
        locaisConcluidos: locaisDoGrupo.length - faltando.length,
        predios: [...g.predios.entries()]
          .sort((a, b) => numerico(a[0], b[0]))
          .map(([predio, p]) => ({ predio: predio || null, total: p.total, contados: p.contados })),
        faltando: faltando.slice(0, LOCAIS_FALTANDO),
        faltandoOcultos: Math.max(0, faltando.length - LOCAIS_FALTANDO),
      };
    });

  const proxima = contagem.status === 'ENCERRADA' && outras[0] ? { id: outras[0].id, nome: outras[0].nome, rotuloCopia: rotuloCopia(outras[0].dataCopia) } : null;

  return {
    contagem: montarContagem(contagem),
    proxima,
    ignorados: ignorados.size,
    modo: contagem.status === 'ATIVA' ? 'AO_VIVO' : 'HISTORICO',
    periodo: { inicio: contagem.criadaEm.toISOString(), fim: contagem.encerradaEm?.toISOString() ?? null },
    atualizadoEm: new Date().toISOString(),
    empresas: contagem.empresas.map((codigo) => ({ codigo, nome: nomeEmpresa(codigo) })),
    empresaSelecionada: null,
    cicloSelecionado: contagem.id,
    totais: {
      itens: universo.length,
      contados,
      pendentes: universo.length - contados,
      emAndamento: mapa.reduce((t, r) => t + r.emAndamento, 0),
      divergencias,
      divergenciaLocal: linhas.filter((l) => l.foraDoLocal).length,
      // Produtos com o saldo certo, mas em lugar errado.
      divergenciasDeLocal: new Set(linhas.filter((l) => l.tipoDivergencia === 'LOCAL').map((l) => `${l.codigoProduto}|${l.empresaCodigo}`)).size,
      segundaContagem: linhas.filter((l) => l.recontagem === 'PENDENTE').length,
      percentualConcluido: universo.length ? Math.round((contados / universo.length) * 1000) / 10 : 0,
      acuracia: acuraciaFisica,
      itensSemCusto: semCusto,
      quarentena,
    },
    valores: {
      contado: Math.round(valorContado * 100) / 100,
      esperado: Math.round(valorTotal * 100) / 100,
      divergenciaAbsoluta: Math.round(divergenciaAbs * 100) / 100,
      sobra: Math.round(sobraV * 100) / 100,
      falta: Math.round(faltaV * 100) / 100,
      aContar: Math.round(valorAContar * 100) / 100,
    },
    ranking: [...porUsuario.entries()]
      .map(([usuarioId, u]) => ({
        usuarioId,
        nome: u.nome,
        contados: u.contados,
        divergencias: u.divergencias,
        acuracia: u.contados ? Math.round(((u.contados - u.divergencias) / u.contados) * 1000) / 10 : 100,
        pendentes: 0,
        valorContado: 0,
      }))
      .sort((a, b) => b.contados - a.contados),
    porDia: [...porDia.entries()].sort().map(([dia, d]) => ({ dia, contados: d.contados, divergencias: d.divergencias, valorContado: 0 })),
    grupos: [],
    predios: mapa.flatMap((r) => r.predios.map((p) => ({ rua: r.rua, predio: p.predio, total: p.total, contados: p.contados, pendentes: p.total - p.contados, divergencias: p.divergencias }))),
    acuracidade: {
      acuraciaFisica,
      acuraciaFinanceira,
      metaFisica: 98,
      metaFinanceira: 99,
      faltas,
      sobras,
      reservados: { ...reservados, valor: Math.round(reservados.valor * 100) / 100 },
      topDivergenciaFinanceira: topFin.sort((a, b) => b.valor - a.valor).slice(0, 8),
      topDivergenciaFisica: topFis.sort((a, b) => b.quantidade - a.quantidade).slice(0, 8),
    },
    mapa,
    progressoLocais,
    operadoresAtivos: new Set(sessoesAbertas.map((s) => s.usuarioId)).size,
  };
}

// ---------------------------------------------------------------------------
// Produtividade de quem contou (Visão geral)
// ---------------------------------------------------------------------------
//
// Tempo contando = o tempo com local aberto, somando os intervalos entre
// abrir o local, cada registro e finalizar. Intervalo maior que 15 min é
// pausa (almoço, local esquecido aberto) e não entra. Itens são os de 1ª
// contagem, como no ranking; recontagens contam à parte. Item zerado ao
// finalizar não foi contado por ninguém e fica de fora.

const PAUSA_MAX_MS = 15 * 60_000;

export interface ProdutividadeColaborador {
  usuarioId: string;
  nome: string;
  itens: number;
  recontagens: number;
  divergencias: number;
  acuracia: number;
  locais: number;
  tempoMinutos: number;
  itensPorHora: number | null;
  minutosPorLocal: number | null;
  segundosPorItem: number | null;
  primeiro: string | null;
  ultimo: string | null;
  contandoAgora: boolean;
}

export function produtividadeContagem(contagemId: string): Promise<ProdutividadeColaborador[]> {
  return lembrar(cacheDashboard, `produtividade:${contagemId}`, () => montarProdutividade(contagemId));
}

async function montarProdutividade(contagemId: string): Promise<ProdutividadeColaborador[]> {
  const [{ linhas }, sessoes] = await Promise.all([
    relatorioContagemLivre(contagemId),
    prisma.contagemLivreSessao.findMany({
      where: { contagemId },
      select: {
        usuarioId: true,
        iniciadaEm: true,
        finalizadaEm: true,
        usuario: { select: { nome: true } },
        registros: {
          where: { zeradoPor: null },
          select: { registradoEm: true, iniciadoEm: true, numeroContagem: true, codigoProduto: true, localCodigo: true, empresaCodigo: true },
          orderBy: { registradoEm: 'asc' },
        },
      },
    }),
  ]);
  const divergente = new Set(linhas.filter((l) => l.tipoDivergencia === 'ESTOQUE').map((l) => `${l.codigoProduto}|${l.localCodigo}|${l.empresaCodigo}`));

  type Acumulado = Omit<ProdutividadeColaborador, 'acuracia' | 'tempoMinutos' | 'itensPorHora' | 'minutosPorLocal' | 'segundosPorItem'> & {
    tempoMs: number;
    itemMs: number;
    itensComTempo: number;
  };
  const porUsuario = new Map<string, Acumulado>();
  for (const s of sessoes) {
    const u: Acumulado = porUsuario.get(s.usuarioId) ?? {
      usuarioId: s.usuarioId,
      nome: s.usuario.nome,
      itens: 0,
      recontagens: 0,
      divergencias: 0,
      locais: 0,
      primeiro: null,
      ultimo: null,
      contandoAgora: false,
      tempoMs: 0,
      itemMs: 0,
      itensComTempo: 0,
    };
    if (s.finalizadaEm) u.locais += 1;
    else u.contandoAgora = true;

    const marcos = [s.iniciadaEm.getTime(), ...s.registros.map((r) => r.registradoEm.getTime())];
    if (s.finalizadaEm) marcos.push(s.finalizadaEm.getTime());
    marcos.sort((a, b) => a - b);
    for (let i = 1; i < marcos.length; i += 1) {
      const intervalo = marcos[i] - marcos[i - 1];
      if (intervalo > 0 && intervalo <= PAUSA_MAX_MS) u.tempoMs += intervalo;
    }

    for (const r of s.registros) {
      if (r.numeroContagem === 1) {
        u.itens += 1;
        if (divergente.has(`${r.codigoProduto}|${r.localCodigo}|${r.empresaCodigo}`)) u.divergencias += 1;
      } else {
        u.recontagens += 1;
      }
      const item = r.registradoEm.getTime() - r.iniciadoEm.getTime();
      if (item > 0 && item <= PAUSA_MAX_MS) {
        u.itemMs += item;
        u.itensComTempo += 1;
      }
      const em = r.registradoEm.toISOString();
      if (!u.primeiro || em < u.primeiro) u.primeiro = em;
      if (!u.ultimo || em > u.ultimo) u.ultimo = em;
    }
    porUsuario.set(s.usuarioId, u);
  }

  const umaCasa = (v: number) => Math.round(v * 10) / 10;
  return [...porUsuario.values()]
    .filter((u) => u.itens + u.recontagens > 0 || u.contandoAgora)
    .map(({ tempoMs, itemMs, itensComTempo, ...u }) => {
      const horas = tempoMs / 3_600_000;
      const contados = u.itens + u.recontagens;
      return {
        ...u,
        acuracia: u.itens ? umaCasa(((u.itens - u.divergencias) / u.itens) * 100) : 100,
        tempoMinutos: Math.round(tempoMs / 60_000),
        itensPorHora: tempoMs >= 60_000 && contados ? umaCasa(contados / horas) : null,
        minutosPorLocal: u.locais ? umaCasa(tempoMs / 60_000 / u.locais) : null,
        segundosPorItem: itensComTempo ? Math.round(itemMs / itensComTempo / 1000) : null,
      };
    })
    .sort((a, b) => b.itens - a.itens);
}

export async function gerarProdutividadeXlsx(contagemId: string): Promise<{ buffer: ExcelJS.Buffer; nomeArquivo: string }> {
  const contagem = await prisma.contagemLivre.findUnique({ where: { id: contagemId }, select: { nome: true } });
  if (!contagem) throw new ErroContagemLivre('Contagem não encontrada.', 'NAO_ENCONTRADA');
  const lista = await produtividadeContagem(contagemId);

  const workbook = new ExcelJS.Workbook();
  const planilha = workbook.addWorksheet('Quem contou');
  planilha.addRow([`Quem contou · ${contagem.nome}`]).font = { bold: true, size: 14 };
  planilha.addRow([`Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`]);
  planilha.addRow(['Tempo contando: tempo com local aberto, sem pausas de mais de 15 minutos. Itens: 1ª contagem; recontagens à parte.']);
  planilha.addRow([]);
  const horas = (min: number) => `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
  const colunas: [string, number, (u: ProdutividadeColaborador) => string | number | null, string?][] = [
    ['Colaborador', 24, (u) => u.nome],
    ['Itens contados', 12, (u) => u.itens, '#,##0'],
    ['Recontagens', 12, (u) => u.recontagens, '#,##0'],
    ['Divergências', 12, (u) => u.divergencias, '#,##0'],
    ['Acerto', 10, (u) => u.acuracia / 100, '0.0%'],
    ['Locais finalizados', 12, (u) => u.locais, '#,##0'],
    ['Tempo contando', 12, (u) => horas(u.tempoMinutos)],
    ['Itens por hora', 11, (u) => u.itensPorHora, '#,##0.0'],
    ['Minutos por local', 11, (u) => u.minutosPorLocal, '#,##0.0'],
    ['Segundos por item', 11, (u) => u.segundosPorItem, '#,##0'],
    ['Primeiro registro', 19, (u) => formatoHora(u.primeiro)],
    ['Último registro', 19, (u) => formatoHora(u.ultimo)],
  ];
  const cab = planilha.addRow(colunas.map((c) => c[0]));
  cab.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  cab.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E3D' } };
  });
  for (const u of lista) {
    const linha = planilha.addRow(colunas.map((c) => c[2](u)));
    colunas.forEach((c, i) => {
      if (c[3]) linha.getCell(i + 1).numFmt = c[3];
    });
  }
  colunas.forEach((c, i) => {
    planilha.getColumn(i + 1).width = c[1];
  });
  planilha.views = [{ state: 'frozen', ySplit: cab.number }];
  const nome = contagem.nome.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return { buffer: await workbook.xlsx.writeBuffer(), nomeArquivo: `quem-contou-${nome || 'contagem'}.xlsx` };
}

// O slide "Quarentena" da TV, no formato que ela já desenha.
export async function dashboardQuarentena(contagemId: string) {
  const itens = await listarQuarentena({ contagemId });
  const valor = (q: ItemQuarentenaDTO) => Math.abs(q.quantidadeDivergente) * (q.custoUnitario ?? 0);
  return {
    atualizadoEm: new Date().toISOString(),
    totais: {
      itens: itens.length,
      skus: new Set(itens.map((q) => q.codigoProduto)).size,
      quantidade: itens.reduce((t, q) => t + Math.abs(q.quantidadeDivergente), 0),
      custo: Math.round(itens.reduce((t, q) => t + valor(q), 0) * 100) / 100,
    },
    itens: itens.map((q) => ({
      codigoProduto: q.codigoProduto,
      descricao: q.descricao,
      unidade: q.unidade,
      local: q.local,
      empresaNome: q.empresa,
      quantidade: Math.abs(q.quantidadeDivergente),
      custoUnitario: q.custoUnitario ?? 0,
      valorTotal: Math.round(valor(q) * 100) / 100,
    })),
  };
}

// Locais ignorados (Configurações → Locais).
export async function listarLocaisIgnorados() {
  const linhas = await prisma.localIgnorado.findMany({ include: { criadoPor: { select: { nome: true } } }, orderBy: { localCodigo: 'asc' } });
  return linhas.map((l) => ({ localCodigo: l.localCodigo, local: l.local, motivo: l.motivo, criadoPor: l.criadoPor.nome, criadoEm: l.criadoEm.toISOString() }));
}

export async function ignorarLocais(locais: { localCodigo: string; local: string }[], usuarioId: string, motivo?: string) {
  let novos = 0;
  for (const l of locais) {
    const r = await prisma.localIgnorado.upsert({
      where: { localCodigo: l.localCodigo },
      update: {},
      create: { localCodigo: l.localCodigo, local: l.local, motivo: motivo?.trim() || null, criadoPorId: usuarioId },
    });
    if (r.criadoPorId === usuarioId && Date.now() - r.criadoEm.getTime() < 5000) novos += 1;
  }
  esquecerIgnorados();
  esquecerRelatorio();
  void registrarLog(usuarioId, 'LOCAL_IGNORADO', locais.length === 1 ? `Passou a ignorar o local ${locais[0].local}.` : `Passou a ignorar ${locais.length} locais.`, {
    locais: locais.map((l) => l.localCodigo),
    motivo,
  });
  return { ignorados: locais.length, novos };
}

export async function reativarLocal(localCodigo: string, usuarioId: string) {
  const l = await prisma.localIgnorado.findUnique({ where: { localCodigo } });
  if (!l) return;
  await prisma.localIgnorado.delete({ where: { localCodigo } });
  esquecerIgnorados();
  esquecerRelatorio();
  void registrarLog(usuarioId, 'LOCAL_REATIVADO', `Voltou a considerar o local ${l.local}.`, { localCodigo });
}

// Busca de locais pra marcar como ignorados: o retrato da contagem mais
// recente diz quantos itens cada local tem — é o que ajuda a decidir.
export async function buscarLocais(busca: string) {
  const termo = busca.trim();
  if (termo.length < 2) return [];
  const recente = await prisma.contagemLivre.findFirst({ where: { status: { in: ['ATIVA', 'ENCERRADA'] } }, orderBy: { criadaEm: 'desc' } });
  const ignorados = await codigosIgnorados();
  if (recente) {
    const grupos = await prisma.contagemLivreEstoque.groupBy({
      by: ['localCodigo', 'local'],
      where: {
        contagemId: recente.id,
        OR: [{ localCodigo: { startsWith: termo } }, { local: { contains: termo, mode: 'insensitive' } }],
      },
      _count: { _all: true },
      orderBy: { localCodigo: 'asc' },
      take: 300,
    });
    if (grupos.length > 0) {
      return grupos.map((g) => ({ localCodigo: g.localCodigo, local: g.local, itens: g._count._all, ignorado: ignorados.has(g.localCodigo) }));
    }
  }
  const unico = /^\d+$/.test(termo) ? await getLocalSankhya(termo).catch(() => null) : null;
  return unico ? [{ localCodigo: unico.localCodigo, local: unico.local, itens: 0, ignorado: ignorados.has(unico.localCodigo) }] : [];
}
