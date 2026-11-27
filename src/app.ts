import path from 'node:path';

import compression from 'compression';
import cors from 'cors';
import express from 'express';

import { env } from './lib/env';

import { appVersaoRouter } from './routes/appVersao.routes';
import { authRouter } from './routes/auth.routes';
import { conferenciaDiariaRouter } from './routes/conferenciaDiaria.routes';
import { cicloRouter } from './routes/ciclo.routes';
import { contagemItensRouter, contagemRouter } from './routes/contagem.routes';
import { dashboardRouter } from './routes/dashboard.routes';
import { divergenciasRouter } from './routes/divergencias.routes';
import { historicoRouter } from './routes/historico.routes';
import { itemConferenciaRouter } from './routes/itemConferencia.routes';
import { movimentacoesRouter } from './routes/movimentacoes.routes';
import { negativadosRouter } from './routes/negativados.routes';
import { notificacoesRouter } from './routes/notificacoes.routes';
import { projetoRouter } from './routes/projeto.routes';
import { relatoriosRouter } from './routes/relatorios.routes';
import { tarefaRouter } from './routes/tarefa.routes';
import { usuariosRouter } from './routes/usuarios.routes';
import { contagemLivreRouter } from './routes/contagemLivre.routes';
import { configuracoesRouter } from './routes/configuracoes.routes';
import { validacaoLocaisRouter } from './routes/validacaoLocais.routes';
import { consultaProdutosRouter } from './routes/consultaProdutos.routes';
import { CAPACIDADES_FLUXO_LIVRE } from './services/operacaoLivre.service';

export const app = express();

// CORS restrito a origens conhecidas.
//
// Devolver `false` (em vez de lançar erro) é proposital: assim o servidor
// simplesmente não manda o cabeçalho Access-Control-Allow-Origin e o próprio
// navegador barra a chamada de outra origem. Lançar erro aqui viraria um 500
// até em requisição same-origin do painel, que manda cabeçalho Origin em POST
// mas não precisa de CORS nenhum.
//
// Requisição sem Origin (app no celular, curl, health check) segue liberada:
// CORS é uma proteção de navegador e não se aplica a elas.
app.use(
  cors({
    origin: (origem, callback) =>
      callback(null, !origem || env.origensPermitidas.includes(origem)),
  })
);
app.use(express.json());

// Compressão (gzip) de tudo que sai: JSON e o próprio painel. Sem ela o painel
// baixava 2,4 MB de JavaScript a cada abertura e o relatório de uma contagem
// grande ia inteiro (1,5 MB em 10/10/2026, a caminho de ~9 MB no fim do
// inventário) a cada minuto, por aba aberta. Comprimidos: 620 KB e 180 KB.
// Foto não entra — JPEG já é comprimido, e a imagem não ganharia nada.
app.use(
  compression({
    filter: (req, res) => !String(res.getHeader('Content-Type') ?? '').startsWith('image/') && compression.filter(req, res),
  })
);

// Painel web (build estático do mesmo app Expo) servido pelo próprio backend,
// no mesmo domínio da API — o que torna as chamadas do painel same-origin.
// Gerado com `npm run build:painel` no repositório do app.
const PASTA_PAINEL = path.resolve(__dirname, '..', 'public', 'painel');

// Os arquivos de _expo/static têm o hash do conteúdo no nome: um build novo
// gera nomes novos, então o navegador pode guardá-los pra sempre. O
// index.html continua sem cache, e é ele que aponta pros nomes da vez.
app.use(
  '/painel/_expo/static',
  express.static(path.join(PASTA_PAINEL, '_expo', 'static'), { immutable: true, maxAge: '365d' })
);
app.use('/painel', express.static(PASTA_PAINEL));
// SPA: qualquer rota interna (/painel/admin/relatorios) devolve o index.html
// e o roteamento acontece no navegador. Usa `use` em vez de um curinga de
// rota porque o Express 5 mudou a sintaxe de wildcard.
app.use('/painel', (_req, res) => res.sendFile(path.join(PASTA_PAINEL, 'index.html')));

// Auto-update do APK (rota pública). Precisa vir ANTES do app web em /app:
// o fallback de SPA logo abaixo responde index.html pra qualquer /app/*, e
// registrada depois dele, /app/versao devolvia HTML e o app nunca via a
// versão nova.
app.use('/app/versao', appVersaoRouter);

// O app do celular para o navegador (iPhone, chamado #638): mesma ideia do
// painel, em /app.
const PASTA_APP = path.resolve(__dirname, '..', 'public', 'app');
app.use('/app/_expo/static', express.static(path.join(PASTA_APP, '_expo', 'static'), { immutable: true, maxAge: '365d' }));
app.use('/app', express.static(PASTA_APP));
app.use('/app', (_req, res) => res.sendFile(path.join(PASTA_APP, 'index.html')));

app.get('/health', (_req, res) => res.json({ ok: true, fluxoLivre: CAPACIDADES_FLUXO_LIVRE }));

app.use('/auth', authRouter);
app.use('/usuarios', usuariosRouter);
app.use('/contagem-livre', contagemLivreRouter);
app.use('/configuracoes', configuracoesRouter);
app.use('/validacao-locais', validacaoLocaisRouter);
app.use('/consulta-produtos', consultaProdutosRouter);
app.use('/movimentacoes', movimentacoesRouter);
app.use('/item-conferencia', itemConferenciaRouter);
app.use('/notificacoes', notificacoesRouter);
app.use('/divergencias', divergenciasRouter);
app.use('/relatorios', relatoriosRouter);
app.use('/conferencia-diaria', conferenciaDiariaRouter);
app.use('/historico-contagem', historicoRouter);
app.use('/dashboard', dashboardRouter);
app.use('/ciclos', cicloRouter);
app.use('/tarefas', tarefaRouter);
app.use('/projetos', projetoRouter);
app.use('/contagem', contagemRouter);
app.use('/contagem-itens', contagemItensRouter);
app.use('/produtos-negativados', negativadosRouter);
