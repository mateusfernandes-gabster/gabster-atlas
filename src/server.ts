import 'dotenv/config';
// Log stream deve ser importado ANTES de qualquer outro módulo que usa console.*
import './services/log-stream.service.js';
import Fastify from 'fastify';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyJwt from '@fastify/jwt';
import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';

import { inicializarScores } from './services/startup.service.js';
import { authRoutes }      from './routes/auth.js';
import { empresasRoutes }  from './routes/empresas.js';
import { pessoasRoutes }   from './routes/pessoas.js';
import { scoresRoutes }    from './routes/scores.js';
import { mercadoRoutes }   from './routes/mercado.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { agentesRoutes }   from './routes/agentes.js';
import { exportarRoutes }  from './routes/exportar.js';
import { importarRoutes }  from './routes/importar.js';
import { camposRoutes }        from './routes/campos.js';
import { enriquecimentoRoutes } from './routes/enriquecimento.js';
import { instagramRoutes }      from './routes/instagram.js';
import { cauRoutes }            from './routes/cau.js';
import { uiRoutes }             from './routes/ui.js';
import networkRoutes             from './routes/network.js';

const PORT = Number(process.env.PORT) || 4000;

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL || 'info' },
  trustProxy: true,
  bodyLimit: 20 * 1024 * 1024, // 20 MB — necessário para importação de planilhas
});

// ── Plugins — CORS deve vir ANTES do Helmet ───────────────────
// Helmet pode adicionar Cross-Origin-Resource-Policy: same-origin
// que bloqueia requisições cross-origin mesmo com CORS configurado.
await app.register(fastifyCors, {
  origin: (origin, cb) => {
    if (!origin || origin.includes('localhost') || origin.includes('127.0.0.1')) {
      cb(null, true);
    } else {
      const permitidos = process.env.CORS_ORIGIN?.split(',') || [];
      cb(null, permitidos.includes(origin));
    }
  },
  credentials: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
  exposedHeaders: ['Content-Type'],
  preflightContinue: false,
  optionsSuccessStatus: 204,
});

await app.register(fastifyHelmet, {
  global: true,
  // Desabilita políticas que interferem com CORS em dev
  crossOriginResourcePolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
});

await app.register(fastifyCookie, {
  secret: process.env.COOKIE_SECRET!,
});

await app.register(fastifyJwt, {
  secret: process.env.JWT_SECRET!,
  cookie: { cookieName: 'refreshToken', signed: false },
  sign: { expiresIn: '15m' },
});

await app.register(fastifyRateLimit, {
  max: 100,
  timeWindow: '1 minute',
  redis: undefined, // TODO: passar cliente Redis aqui
});

// ── Parsers: aceita body vazio em POST sem parâmetros ─────────
// Cobre dois casos comuns:
//  1. application/json com body vazio (curl -H "Content-Type: application/json")
//  2. application/x-www-form-urlencoded (padrão do PowerShell Invoke-RestMethod)
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  if (!body || (body as string).trim() === '') { done(null, {}); return; }
  try { done(null, JSON.parse(body as string)); } catch (err) { done(err as Error); }
});
app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, _body, done) => {
  done(null, {});
});

// ── Error handler global ───────────────────────────────────────
app.setErrorHandler((error, _request, reply) => {
  app.log.error(error);
  reply.code(error.statusCode ?? 500).send({
    success: false,
    error: {
      code: error.code ?? 'INTERNAL_ERROR',
      message: process.env.NODE_ENV === 'production' ? 'Erro interno do servidor' : error.message,
    },
  });
});

// ── Hook de debug — loga todos os métodos não-GET ──────────────
app.addHook('onRequest', (request, _reply, done) => {
  if (request.method !== 'GET' && request.method !== 'OPTIONS') {
    console.log(`[DEBUG] ${request.method} ${request.url} | origin: ${request.headers.origin || 'same'}`);
  }
  done();
});

// ── Rotas ──────────────────────────────────────────────────────
await app.register(authRoutes,      { prefix: '/api/v1/auth' });
await app.register(empresasRoutes,  { prefix: '/api/v1/empresas' });
await app.register(pessoasRoutes,   { prefix: '/api/v1/pessoas' });
await app.register(scoresRoutes,    { prefix: '/api/v1/scores' });
await app.register(mercadoRoutes,   { prefix: '/api/v1/mercado' });
await app.register(dashboardRoutes, { prefix: '/api/v1/dashboard' });
await app.register(agentesRoutes,   { prefix: '/api/v1/agentes' });
await app.register(exportarRoutes,  { prefix: '/api/v1/exportar' });
await app.register(importarRoutes,  { prefix: '/api/v1/importar' });
await app.register(camposRoutes,          { prefix: '/api/v1/campos' });
await app.register(enriquecimentoRoutes,  { prefix: '/api/v1/enriquecimento' });
await app.register(instagramRoutes,       { prefix: '/api/v1/instagram' });
await app.register(cauRoutes,             { prefix: '/api/v1/cau' });
await app.register(networkRoutes,         { prefix: '/api/v1/network' });
await app.register(uiRoutes);  // dashboard em / e /dashboard

// ── Health check ───────────────────────────────────────────────
app.get('/health', async () => ({ status: 'ok', version: '1.0.0' }));

// ── Migração automática da view empresa_completa ───────────────
try {
  const { pool: dbPool } = await import('./db/index.js');
  // DROP + CREATE para permitir mudanças na estrutura sem conflito
  await dbPool.query(`DROP VIEW IF EXISTS empresa_completa`);
  await dbPool.query(`
    CREATE VIEW empresa_completa AS
    SELECT
      e.*,
      s.score_geral, s.score_estrutura, s.score_digital,
      s.score_relacionamento, s.score_potencial_gabster,
      s.classificacao, s.breakdown AS score_breakdown,
      pd.instagram_handle, pd.ig_bio, pd.ig_nome_exibido,
      pd.ig_seguidores, pd.ig_freq_posts, pd.ig_tipo_conteudo,
      pd.site_possui, pd.site_nivel,
      pd.arq_evidencia, pd.arq_score, pd.arq_handles, pd.arq_snippet, pd.arq_analisado,
      gd.nota AS google_nota, gd.total_avaliacoes AS google_avaliacoes, gd.palavras_chave AS google_palavras,
      (SELECT COUNT(*) FROM relacionamentos r WHERE r.empresa_id = e.id AND r.ativo = TRUE) AS total_arquitetos_relacionados,
      (
        SELECT json_agg(json_build_object(
          'handle',            p.instagram_url,
          'nome',              p.nome,
          'tipo',              r.tipo,
          'cau_numero',        p.cau_numero,
          'cau_situacao',      p.cau_situacao,
          'cau_especialidade', p.cau_especialidade,
          'cau_verificado',    p.cau_verificado_em IS NOT NULL
        ) ORDER BY r.intensidade DESC NULLS LAST)
        FROM relacionamentos r JOIN pessoas p ON p.id = r.arquiteto_id
        WHERE r.empresa_id = e.id AND r.ativo = TRUE
      ) AS arquitetos_relacionados,
      (SELECT array_agg(t.nome) FROM empresa_tags et JOIN tags t ON t.id = et.tag_id WHERE et.empresa_id = e.id) AS tags
    FROM empresas e
    LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
    LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
    LEFT JOIN google_data gd ON gd.empresa_id = e.id
    WHERE e.deletado_em IS NULL
  `);
  console.log('[startup] ✅ View empresa_completa atualizada com campos CAU');
} catch (viewErr) {
  console.warn('[startup] Aviso ao atualizar view:', (viewErr as Error).message);
}

// ── Iniciar ────────────────────────────────────────────────────
try {
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`🚀 Gabster Atlas API rodando na porta ${PORT}`);

  // Recalcula scores de empresas novas em background (não bloqueia as rotas)
  inicializarScores().catch(err =>
    console.error('[startup] Erro no warmup de scores:', err)
  );
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
