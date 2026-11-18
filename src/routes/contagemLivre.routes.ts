import { Request, Response, Router } from 'express';
import multer from 'multer';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';

import { autenticar, exigirAdmin, exigirContador, exigirGestor, exigirLeitura } from '../middleware/auth';
import * as servico from '../services/contagemLivre.service';
import { ErroContagemLivre } from '../services/contagemLivre.service';

// Contagem livre — ver services/contagemLivre.service.ts.
//
// Foto em memória, nunca em disco, e direto pro MinIO privado: o mesmo
// caminho das contagens antigas.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

export const contagemLivreRouter = Router();

// O app decide o que fazer pelo `codigo`, não pelo texto: SESSAO_ABERTA vira
// "finalizar e abrir o novo?", JA_CONTADO vira aviso, e por aí vai.
function responderErro(res: Response, erro: unknown) {
  if (erro instanceof ErroContagemLivre) {
    const status =
      erro.codigo === 'NAO_ENCONTRADA' ? 404
      : erro.codigo === 'NAO_AUTORIZADO' || erro.codigo === 'LIBERACAO_RECUSADA' ? 403
      : ['SESSAO_ABERTA', 'JA_CONTADO', 'EMPRESA_OCUPADA', 'TEM_REGISTROS', 'REABERTURA_PENDENTE', 'JA_DECIDIDA', 'LOCAL_OCUPADO', 'ITENS_FALTANDO'].includes(erro.codigo) ? 409
      : 400;
    res.status(status).json({ erro: erro.message, codigo: erro.codigo, ...(erro.detalhes ?? {}) });
    return;
  }
  if (erro instanceof z.ZodError) {
    res.status(400).json({ erro: 'Dados inválidos.', detalhes: erro.flatten() });
    return;
  }
  console.error('[contagem-livre]', erro);
  res.status(500).json({ erro: erro instanceof Error ? erro.message : 'Não foi possível concluir. Tente de novo.' });
}

const rota =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (erro) {
      responderErro(res, erro);
    }
  };

const param = (req: Request, nome: string) => String((req.params as Record<string, string>)[nome]);
const usuarioId = (req: Request) => req.usuario!.sub;

// Multipart manda tudo como texto.
const booleano = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .optional()
  .transform((v) => v === true || v === 'true');

// ---- Colaborador ---------------------------------------------------------

contagemLivreRouter.get('/estado', autenticar, exigirContador, rota(async (req, res) => {
  res.json(await servico.estadoDoColaborador(usuarioId(req)));
}));

// O rótulo "Cópia Estoque Dia ..." que o painel mostra em toda página.
contagemLivreRouter.get('/em-uso', autenticar, rota(async (_req, res) => {
  res.json(await servico.copiasEmUso());
}));

contagemLivreRouter.get('/sessoes/:sessaoId', autenticar, exigirContador, rota(async (req, res) => {
  res.json(await servico.getSessao(usuarioId(req), param(req, 'sessaoId')));
}));

const conferirSchema = z.object({
  codigo: z.string().trim().max(80).optional(),
  codigoProduto: z.string().trim().max(20).optional(),
  confirmarForaDoLocal: booleano,
});

contagemLivreRouter.post('/sessoes/:sessaoId/produto', autenticar, exigirContador, rota(async (req, res) => {
  const dados = conferirSchema.parse(req.body);
  res.json(await servico.conferirProduto({ usuarioId: usuarioId(req), sessaoId: param(req, 'sessaoId'), ...dados }));
}));

const registrarSchema = z.object({
  codigoProduto: z.string().trim().min(1).max(20),
  quantidade: z.coerce.number(),
  codigoBipado: z.string().trim().max(80).optional(),
  iniciadoEm: z.string().max(40).optional(),
  confirmarForaDoLocal: booleano,
  liberacao: z.string().max(2000).optional(),
});

contagemLivreRouter.post('/sessoes/:sessaoId/autorizar-fora-do-local', autenticar, exigirContador, rota(async (req, res) => {
  const dados = z.object({ codigoProduto: z.string().trim().min(1).max(20), login: z.string().trim().min(1).max(80), senha: z.string().min(1).max(200) }).parse(req.body);
  res.json(await servico.autorizarForaDoLocal({ usuarioId: usuarioId(req), sessaoId: param(req, 'sessaoId'), ...dados }));
}));

contagemLivreRouter.post('/registros/:registroId/autorizar-divergencia', autenticar, exigirContador, rota(async (req, res) => {
  const dados = z.object({ login: z.string().trim().min(1).max(80), senha: z.string().min(1).max(200) }).parse(req.body);
  res.json(await servico.autorizarDivergenciaComSenha({ usuarioId: usuarioId(req), registroId: param(req, 'registroId'), ...dados }));
}));

contagemLivreRouter.post('/registros/:registroId/confirmar', autenticar, exigirContador, rota(async (req, res) => {
  await servico.confirmarDivergencia(usuarioId(req), param(req, 'registroId'));
  res.status(204).end();
}));

contagemLivreRouter.post('/sessoes/:sessaoId/registros', autenticar, exigirContador, upload.single('foto'), rota(async (req, res) => {
  const dados = registrarSchema.parse(req.body);
  const registro = await servico.registrar({
    usuarioId: usuarioId(req),
    sessaoId: param(req, 'sessaoId'),
    ...dados,
    foto: req.file ? { buffer: req.file.buffer, mimeType: req.file.mimetype } : undefined,
  });
  res.status(201).json(registro);
}));

contagemLivreRouter.post('/sessoes/:sessaoId/finalizar-com-liberacao', autenticar, exigirContador, rota(async (req, res) => {
  const dados = z.object({ login: z.string().trim().min(1).max(80), senha: z.string().min(1).max(200) }).parse(req.body);
  res.json(await servico.finalizarComLiberacao({ usuarioId: usuarioId(req), sessaoId: param(req, 'sessaoId'), ...dados }));
}));

contagemLivreRouter.post('/sessoes/:sessaoId/finalizar', autenticar, exigirContador, rota(async (req, res) => {
  res.json(await servico.finalizarLocal(usuarioId(req), param(req, 'sessaoId')));
}));

// O administrador que exclui a contagem de outra pessoa escreve o motivo, que
// vai para os Logs. Quem apaga o próprio registro no celular não manda nada.
const apagarSchema = z.object({ motivo: z.string().trim().max(300).optional() });

contagemLivreRouter.delete('/registros/:registroId', autenticar, exigirContador, rota(async (req, res) => {
  const { motivo } = apagarSchema.parse(req.body ?? {});
  await servico.apagarRegistro(usuarioId(req), param(req, 'registroId'), motivo);
  res.status(204).end();
}));

// Nunca expõe o MinIO: o binário passa por aqui, e só pro gestor.
contagemLivreRouter.get('/registros/:registroId/foto', autenticar, exigirGestor, rota(async (req, res) => {
  const stream = await servico.fotoDoRegistro(param(req, 'registroId'));
  if (!stream) {
    res.status(404).json({ erro: 'Foto não encontrada.' });
    return;
  }
  res.setHeader('Content-Type', 'image/jpeg');
  stream.pipe(res);
}));

// ---- Gestor --------------------------------------------------------------

// Quarentena: tudo o que já foi movido, de todas as contagens.
const periodo = (req: Request) => {
  const de = typeof req.query.de === 'string' ? new Date(req.query.de) : undefined;
  const ate = typeof req.query.ate === 'string' ? new Date(req.query.ate) : undefined;
  return {
    de: de && !Number.isNaN(de.getTime()) ? de : undefined,
    ate: ate && !Number.isNaN(ate.getTime()) ? ate : undefined,
    contagemId: typeof req.query.contagemId === 'string' ? req.query.contagemId : undefined,
  };
};

contagemLivreRouter.get('/quarentena', autenticar, exigirGestor, rota(async (req, res) => {
  res.json(await servico.listarQuarentena(periodo(req)));
}));

contagemLivreRouter.get('/quarentena.xlsx', autenticar, exigirGestor, rota(async (req, res) => {
  const buffer = await servico.gerarQuarentenaXlsx(periodo(req));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="quarentena.xlsx"');
  res.send(Buffer.from(buffer as ArrayBuffer));
}));

// ---- Reabertura de local finalizado (chamado #303) ------------------------

contagemLivreRouter.get('/locais-abertos', autenticar, exigirGestor, rota(async (_req, res) => {
  res.json(await servico.locaisAbertos());
}));

contagemLivreRouter.post('/sessoes/:sessaoId/liberar', autenticar, exigirGestor, rota(async (req, res) => {
  await servico.liberarLocal(usuarioId(req), param(req, 'sessaoId'));
  res.status(204).end();
}));

contagemLivreRouter.get('/reaberturas', autenticar, exigirGestor, rota(async (req, res) => {
  res.json(await servico.listarReaberturas(req.query.todas === 'true'));
}));

const decisaoSchema = z.object({ motivo: z.string().trim().max(300).optional() });

contagemLivreRouter.post('/reaberturas/:reaberturaId/autorizar', autenticar, exigirGestor, rota(async (req, res) => {
  const { motivo } = decisaoSchema.parse(req.body);
  res.json(await servico.decidirReabertura({ reaberturaId: param(req, 'reaberturaId'), usuarioId: usuarioId(req), autorizar: true, motivo }));
}));

contagemLivreRouter.post('/reaberturas/:reaberturaId/recusar', autenticar, exigirGestor, rota(async (req, res) => {
  const { motivo } = decisaoSchema.parse(req.body);
  res.json(await servico.decidirReabertura({ reaberturaId: param(req, 'reaberturaId'), usuarioId: usuarioId(req), autorizar: false, motivo }));
}));

// ---- Autorização de divergência (chamado #571) -----------------------------

contagemLivreRouter.get('/autorizacoes-divergencia', autenticar, exigirGestor, rota(async (_req, res) => {
  res.json(await servico.listarAutorizacoesDivergencia());
}));

contagemLivreRouter.post('/autorizacoes-divergencia/:registroId/autorizar', autenticar, exigirGestor, rota(async (req, res) => {
  const { motivo } = decisaoSchema.parse(req.body ?? {});
  await servico.decidirDivergencia({ usuarioId: usuarioId(req), registroId: param(req, 'registroId'), autorizar: true, motivo });
  res.status(204).end();
}));

contagemLivreRouter.post('/autorizacoes-divergencia/:registroId/recusar', autenticar, exigirGestor, rota(async (req, res) => {
  const { motivo } = decisaoSchema.parse(req.body ?? {});
  await servico.decidirDivergencia({ usuarioId: usuarioId(req), registroId: param(req, 'registroId'), autorizar: false, motivo });
  res.status(204).end();
}));

contagemLivreRouter.delete('/regras-divergencia/:regraId', autenticar, exigirAdmin, rota(async (req, res) => {
  await servico.excluirRegraDivergencia(param(req, 'regraId'), usuarioId(req));
  res.status(204).end();
}));

contagemLivreRouter.get('/copias', autenticar, exigirAdmin, rota(async (_req, res) => {
  res.json(await servico.listarCopiasDisponiveis());
}));

contagemLivreRouter.get('/', autenticar, exigirLeitura, rota(async (_req, res) => {
  res.json(await servico.listarContagensLivres());
}));

const criarSchema = z.object({
  nome: z.string().trim().max(80).optional(),
  dataCopia: z.string(),
  empresas: z.array(z.string()).min(1),
  fotoObrigatoria: z.boolean().optional(),
  travaLocal: z.boolean().optional(),
  travaDuplicada: z.boolean().optional(),
  incluirQuarentena: z.boolean().optional(),
  limiteDivergencia: z.number().min(0).max(1000).nullable().optional(),
  travaFinalizar: z.boolean().optional(),
});

contagemLivreRouter.post('/', autenticar, exigirAdmin, rota(async (req, res) => {
  const dados = criarSchema.parse(req.body);
  res.status(201).json(await servico.criarContagemLivre({ ...dados, usuarioId: usuarioId(req) }));
}));

const atualizarSchema = z.object({
  nome: z.string().trim().max(80).optional(),
  fotoObrigatoria: z.boolean().optional(),
  travaLocal: z.boolean().optional(),
  travaDuplicada: z.boolean().optional(),
  incluirQuarentena: z.boolean().optional(),
  limiteDivergencia: z.number().min(0).max(1000).nullable().optional(),
  travaFinalizar: z.boolean().optional(),
});

contagemLivreRouter.put('/:id/justificativas', autenticar, exigirGestor, rota(async (req, res) => {
  const dados = z
    .object({ codigoProduto: z.string().trim().min(1).max(20), empresaCodigo: z.string().trim().min(1).max(10), texto: z.string().max(1000) })
    .parse(req.body);
  res.json({ justificativa: await servico.salvarJustificativa({ contagemId: param(req, 'id'), ...dados, usuarioId: usuarioId(req) }) });
}));

contagemLivreRouter.get('/:id/regras-divergencia', autenticar, exigirAdmin, rota(async (req, res) => {
  res.json(await servico.listarRegrasDivergencia(param(req, 'id')));
}));

contagemLivreRouter.post('/:id/regras-divergencia', autenticar, exigirAdmin, rota(async (req, res) => {
  const dados = z
    .object({ tipo: z.enum(['PRODUTO', 'LOCAL', 'RUA']), valor: z.string().trim().min(1).max(40), percentual: z.number().min(0).max(1000) })
    .parse(req.body);
  res.status(201).json(await servico.salvarRegraDivergencia({ contagemId: param(req, 'id'), ...dados, usuarioId: usuarioId(req) }));
}));

contagemLivreRouter.patch('/:id', autenticar, exigirAdmin, rota(async (req, res) => {
  res.json(await servico.atualizarContagemLivre(param(req, 'id'), atualizarSchema.parse(req.body), usuarioId(req)));
}));

contagemLivreRouter.post('/:id/encerrar', autenticar, exigirAdmin, rota(async (req, res) => {
  res.json(await servico.encerrarContagemLivre(param(req, 'id'), usuarioId(req)));
}));

contagemLivreRouter.post('/:id/reabrir', autenticar, exigirAdmin, rota(async (req, res) => {
  res.json(await servico.reabrirContagemLivre(param(req, 'id'), usuarioId(req)));
}));

contagemLivreRouter.post('/:id/preparar', autenticar, exigirAdmin, rota(async (req, res) => {
  res.json(await servico.tentarPrepararDeNovo(param(req, 'id')));
}));

contagemLivreRouter.delete('/:id', autenticar, exigirAdmin, rota(async (req, res) => {
  // ?forcar=true apaga junto tudo que foi contado — o painel só manda depois
  // de a pessoa digitar o nome da contagem.
  await servico.excluirContagemLivre(param(req, 'id'), usuarioId(req), req.query.forcar === 'true');
  res.status(204).end();
}));

contagemLivreRouter.get('/:id/relatorio', autenticar, exigirGestor, rota(async (req, res) => {
  // Vai já comprimido (feito uma vez por montagem); o middleware de
  // compressão vê o Content-Encoding e não comprime de novo.
  const corpo = await servico.relatorioComprimido(param(req, 'id'));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
    res.setHeader('Content-Encoding', 'gzip');
    res.send(corpo);
  } else {
    res.send(gunzipSync(corpo));
  }
}));

contagemLivreRouter.get('/:id/relatorio.xlsx', autenticar, exigirGestor, rota(async (req, res) => {
  const { buffer, nomeArquivo } = await servico.gerarRelatorioXlsx(param(req, 'id'));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo}"`);
  res.send(Buffer.from(buffer as ArrayBuffer));
}));

const itemSchema = z.object({
  codigoProduto: z.string().min(1),
  localCodigo: z.string().min(1),
  empresaCodigo: z.string().min(1),
});

contagemLivreRouter.post('/:id/recontagens', autenticar, exigirGestor, rota(async (req, res) => {
  const dados = z
    .object({ itens: z.array(itemSchema).min(1).max(2000), atribuidaParaId: z.string().nullable().optional() })
    .parse(req.body);
  res.json(
    await servico.pedirRecontagem({
      contagemId: param(req, 'id'),
      itens: dados.itens,
      atribuidaParaId: dados.atribuidaParaId ?? null,
      solicitadaPorId: usuarioId(req),
    })
  );
}));

contagemLivreRouter.post('/:id/quarentena', autenticar, exigirAdmin, rota(async (req, res) => {
  const dados = z
    .object({ itens: z.array(itemSchema).min(1).max(2000), observacao: z.string().max(300).optional() })
    .parse(req.body);
  res.json(await servico.moverParaQuarentena({ contagemId: param(req, 'id'), ...dados, usuarioId: usuarioId(req) }));
}));

contagemLivreRouter.get('/:id/dashboard', autenticar, exigirLeitura, rota(async (req, res) => {
  res.json(await servico.dashboardContagemLivre(param(req, 'id')));
}));

contagemLivreRouter.get('/:id/produtividade', autenticar, exigirLeitura, rota(async (req, res) => {
  res.json(await servico.produtividadeContagem(param(req, 'id')));
}));

contagemLivreRouter.get('/:id/produtividade.xlsx', autenticar, exigirLeitura, rota(async (req, res) => {
  const { buffer, nomeArquivo } = await servico.gerarProdutividadeXlsx(param(req, 'id'));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo}"`);
  res.send(Buffer.from(buffer as ArrayBuffer));
}));

contagemLivreRouter.get('/:id/dashboard-quarentena', autenticar, exigirLeitura, rota(async (req, res) => {
  res.json(await servico.dashboardQuarentena(param(req, 'id')));
}));

contagemLivreRouter.post('/:id/recontagens/cancelar', autenticar, exigirGestor, rota(async (req, res) => {
  await servico.cancelarRecontagem({ contagemId: param(req, 'id'), ...itemSchema.parse(req.body) });
  res.status(204).end();
}));

// Por último: "/:id/locais" não pode engolir as rotas fixas acima.
const abrirSchema = z.object({
  codigoLocal: z.string().trim().min(1).max(30),
  numeroContagem: z.coerce.number().int().min(1).max(3).optional(),
  finalizarAberta: z.boolean().optional(),
});

contagemLivreRouter.post('/:id/locais', autenticar, exigirContador, rota(async (req, res) => {
  const dados = abrirSchema.parse(req.body);
  res.status(201).json(await servico.abrirLocal({ usuarioId: usuarioId(req), contagemId: param(req, 'id'), ...dados }));
}));

contagemLivreRouter.get('/:id/meus-registros', autenticar, exigirContador, rota(async (req, res) => {
  res.json(await servico.meusRegistros(usuarioId(req), param(req, 'id')));
}));
