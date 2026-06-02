/**
 * GABSTER ATLAS — Rotas do Agente Instagram
 *
 * Endpoints:
 *   GET  /instagram/stats              → totais de cobertura Instagram
 *   GET  /instagram/arquitetos         → marcenarias com parceiros arquitetos
 *   GET  /instagram/progresso          → status do lote em andamento
 *   POST /instagram/empresa/:id        → enriquece uma empresa (síncrono)
 *   POST /instagram/lote               → inicia enriquecimento em background
 */

import type { FastifyPluginAsync } from 'fastify';
import { pool } from '../db/index.js';
import {
  enriquecerInstagramUnica,
  iniciarEnriquecimentoInstagramLote,
  reprocessarErrosIg,
  progressoIg,
  abrirLoginInstagram,
  statusLogin,
} from '../agents/instagram-agent.js';

export const instagramRoutes: FastifyPluginAsync = async (app) => {

  // ── GET /status ─────────────────────────────────────────────
  // Retorna o estado atual de autenticação: se o sessionid está presente no contexto
  app.get('/status', async (_req, reply) => {
    const info = await statusLogin();
    reply.send({ success: true, data: info });
  });

  // ── GET /stats ──────────────────────────────────────────────
  app.get('/stats', async (_req, reply) => {
    const { rows } = await pool.query(`
      SELECT
        COUNT(e.id)::int                                        AS total_empresas,
        COUNT(pd.instagram_handle)::int                         AS com_handle,
        COUNT(pd.ig_seguidores)::int                            AS com_seguidores,
        COUNT(pd.ig_posts_total)::int                           AS com_posts,
        COUNT(CASE WHEN pd.arq_analisado = TRUE THEN 1 END)::int AS analisadas_arq,
        COUNT(CASE WHEN pd.arq_evidencia = TRUE THEN 1 END)::int AS com_arquitetos,
        ROUND(AVG(pd.ig_seguidores))::int                       AS media_seguidores,
        ROUND(AVG(pd.ig_engajamento_medio), 2)                  AS media_engajamento
      FROM empresas e
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      WHERE e.deletado_em IS NULL
    `);

    // Por estado
    const { rows: porUf } = await pool.query(`
      SELECT
        e.uf,
        COUNT(pd.instagram_handle)::int  AS com_instagram,
        COUNT(CASE WHEN pd.arq_evidencia = TRUE THEN 1 END)::int AS com_arquiteto
      FROM empresas e
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      WHERE e.deletado_em IS NULL AND e.uf IS NOT NULL
      GROUP BY e.uf
      ORDER BY com_instagram DESC
      LIMIT 15
    `);

    reply.send({ success: true, data: { geral: rows[0], porUf } });
  });

  // ── GET /arquitetos ─────────────────────────────────────────
  // Lista marcenarias com evidência de parceria com arquitetos
  app.get('/arquitetos', async (request, reply) => {
    const {
      limite = '50',
      uf,
      tipoRelacao,
    } = request.query as Record<string, string>;

    const lim = Math.min(200, Math.max(1, parseInt(String(limite || '50'), 10) || 50));
    const params: unknown[] = [lim];
    let idx = 2;

    // Valida enum tipoRelacao para evitar injeção SQL (parâmetros são safe, mas enum protege lógica)
    const TIPOS_VALIDOS = ['parceria_confirmada', 'indicio'];
    if (tipoRelacao && !TIPOS_VALIDOS.includes(tipoRelacao)) {
      return reply.code(400).send({
        success: false,
        error: { code: 'INVALID_TIPO', message: `tipoRelacao deve ser um de: ${TIPOS_VALIDOS.join(', ')}` },
      });
    }

    const filtros: string[] = [];
    if (uf) { filtros.push(`e.uf = $${idx++}`); params.push(uf.toUpperCase().slice(0, 2)); }
    if (tipoRelacao) { filtros.push(`r.tipo = $${idx++}`); params.push(tipoRelacao); }
    const whereExtra = filtros.length > 0 ? `AND ${filtros.join(' AND ')}` : '';

    const { rows } = await pool.query(`
      SELECT DISTINCT
        e.id,
        COALESCE(e.nome_fantasia, e.razao_social) AS empresa,
        e.uf,
        e.municipio,
        e.porte,
        pd.instagram_handle  AS ig_handle,
        pd.ig_seguidores     AS seguidores,
        pd.arq_score,
        pd.arq_handles,
        pd.arq_snippet,
        -- Arquitetos vinculados
        json_agg(json_build_object(
          'handle', p.instagram_url,
          'nome',   p.nome,
          'tipo',   r.tipo,
          'intensidade', r.intensidade
        ) ORDER BY r.intensidade DESC) FILTER (WHERE r.id IS NOT NULL) AS arquitetos
      FROM empresas e
      JOIN presenca_digital pd ON pd.empresa_id = e.id
      LEFT JOIN relacionamentos r ON r.empresa_id = e.id AND r.ativo = TRUE
      LEFT JOIN pessoas p ON p.id = r.arquiteto_id AND p.tipo = 'arquiteto'
      WHERE e.deletado_em IS NULL
        AND pd.arq_evidencia = TRUE
        ${whereExtra}
      GROUP BY e.id, e.nome_fantasia, e.razao_social, e.uf, e.municipio, e.porte,
               pd.instagram_handle, pd.ig_seguidores, pd.arq_score, pd.arq_handles, pd.arq_snippet
      ORDER BY pd.arq_score DESC NULLS LAST, pd.ig_seguidores DESC NULLS LAST
      LIMIT $1
    `, params);

    reply.send({ success: true, total: rows.length, data: rows });
  });

  // ── GET /progresso ──────────────────────────────────────────
  app.get('/progresso', async (_req, reply) => {
    const elapsed = progressoIg.iniciadoEm
      ? Math.round((Date.now() - progressoIg.iniciadoEm.getTime()) / 1000)
      : null;

    reply.send({
      success: true,
      data: {
        rodando:    progressoIg.rodando,
        total:      progressoIg.total,
        processados: progressoIg.processados,
        ok:         progressoIg.ok,
        erros:      progressoIg.erros,
        iniciadoEm: progressoIg.iniciadoEm,
        elapsedSeg: elapsed,
        percentual: progressoIg.total > 0
          ? Math.round((progressoIg.processados / progressoIg.total) * 100)
          : 0,
      },
    });
  });

  // ── POST /empresa/:id ───────────────────────────────────────
  app.post('/empresa/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body as Record<string, unknown>) || {};

    // Valida UUID
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply.code(400).send({
        success: false,
        error: { code: 'INVALID_ID', message: 'ID deve ser um UUID válido.' },
      });
    }

    const { rows } = await pool.query(`
      SELECT e.id,
             COALESCE(e.nome_fantasia, e.razao_social) AS nome,
             COALESCE(e.municipio, '') AS cidade,
             e.segmento,
             pd.instagram_handle AS handle
      FROM empresas e
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      WHERE e.id = $1 AND e.deletado_em IS NULL
    `, [id]);

    if (!rows[0]) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Empresa não encontrada.' },
      });
    }

    try {
      const resultado = await enriquecerInstagramUnica(
        rows[0] as { id: string; nome: string; cidade: string; segmento: string; handle: string | null },
        {
          coletarPosts:     Math.min(50, Math.max(1, parseInt(String(body.coletarPosts    || 10),  10) || 10)),
          analisarArqPosts: Math.min(50, Math.max(1, parseInt(String(body.analisarArqPosts || 50), 10) || 50)),
          // Busca individual usa somente o Instagram Search — sem abrir Google
          ignorarGoogle:    body.ignorarGoogle !== false, // padrão true
        },
      );
      reply.send({ success: true, data: resultado });
    } catch (e) {
      reply.code(500).send({
        success: false,
        error: {
          code: 'IG_ENRICHMENT_ERROR',
          message: (e as Error).message,
        },
      });
    }
  });

  // ── GET /preview ────────────────────────────────────────────
  // Conta quantas empresas serão processadas com os filtros informados,
  // sem iniciar o lote. Útil para exibir a prévia no modal antes de confirmar.
  app.get('/preview', async (request, reply) => {
    const q = request.query as Record<string, string>;
    const uf = q.uf?.toUpperCase().slice(0, 2) || null;
    const apenasNaoAnalisados  = q.apenasNaoAnalisados !== 'false';
    const apenasHandleSemDados = q.apenasHandleSemDados === 'true';
    const segmentosList = q.segmentos ? q.segmentos.split(',').filter(Boolean) : [];

    const SEGMENTOS_VALIDOS = new Set(['marcenaria', 'arquiteto', 'industria', 'outro']);
    const segFiltro = segmentosList.filter(s => SEGMENTOS_VALIDOS.has(s.toLowerCase()));

    const params: unknown[] = [];
    const conditions: string[] = [
      `e.deletado_em IS NULL`,
      `e.situacao_cadastral = 'ATIVA'`,
    ];

    if (uf) { params.push(uf); conditions.push(`e.uf = $${params.length}`); }
    if (segFiltro.length > 0) {
      const placeholders = segFiltro.map((_, i) => `$${params.length + i + 1}`).join(', ');
      params.push(...segFiltro);
      conditions.push(`e.segmento IN (${placeholders})`);
    }
    if (apenasHandleSemDados) {
      conditions.push(`EXISTS (
        SELECT 1 FROM presenca_digital pd
        WHERE pd.empresa_id = e.id
          AND pd.instagram_handle IS NOT NULL
          AND pd.ig_seguidores IS NULL
          AND (pd.arq_analisado IS NULL OR pd.arq_analisado = FALSE)
      )`);
    } else if (apenasNaoAnalisados) {
      conditions.push(`NOT EXISTS (
        SELECT 1 FROM presenca_digital pd
        WHERE pd.empresa_id = e.id
          AND pd.arq_analisado = TRUE
      )`);
    }

    try {
      const { rows } = await pool.query(`
        SELECT COUNT(e.id)::int AS total
        FROM empresas e
        WHERE ${conditions.join(' AND ')}
      `, params);
      reply.send({ success: true, data: { total: rows[0]?.total ?? 0 } });
    } catch (e) {
      reply.code(500).send({ success: false, error: { code: 'PREVIEW_ERROR', message: (e as Error).message } });
    }
  });

  // ── PATCH e POST /empresa/:id/handle ──────────────────────────
  // Aceita tanto PATCH quanto POST para máxima compatibilidade com browsers/CORS
  const salvarHandle = async (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    const { id } = request.params as { id: string };
    const { instagram_handle } = request.body as { instagram_handle: string | null };

    const handleLimpo = (instagram_handle || '').replace(/^@/, '').trim() || null;

    await pool.query(`
      INSERT INTO presenca_digital (empresa_id, instagram_handle, arq_analisado, coletado_em, agente_versao)
      VALUES ($1, $2, FALSE, NOW(), 'manual')
      ON CONFLICT (empresa_id) DO UPDATE SET
        instagram_handle = $2,
        arq_analisado    = FALSE,
        coletado_em      = NOW()
    `, [id, handleLimpo]);

    // Também atualiza empresas.ig_usuario para aparecer no header do Atlas
    if (handleLimpo) {
      await pool.query(
        `UPDATE empresas SET atualizado_em = NOW() WHERE id = $1`,
        [id],
      );
    }

    reply.send({ success: true, instagram_handle: handleLimpo });
  };

  app.patch('/empresa/:id/handle', salvarHandle);
  app.post('/empresa/:id/handle', salvarHandle);

  // ── POST /login ─────────────────────────────────────────────
  // Abre o browser e executa o fluxo de login no Instagram.
  // Se IG_USERNAME e IG_PASSWORD estiverem no .env → login automático.
  // Caso contrário → aguarda login manual (3 minutos) no browser aberto.
  app.post('/login', async (_req, reply) => {
    try {
      const resultado = await abrirLoginInstagram();
      reply.code(resultado.sucesso ? 200 : 400).send({
        success: resultado.sucesso,
        message: resultado.mensagem,
      });
    } catch (e) {
      reply.code(500).send({
        success: false,
        error: { code: 'LOGIN_ERROR', message: (e as Error).message },
      });
    }
  });

  // ── POST /lote ──────────────────────────────────────────────
  app.post('/lote', async (request, reply) => {
    // CAS: impede duplo disparo mesmo em requests concorrentes
    if (progressoIg.rodando) {
      // Auto-reset se o lote estiver travado há mais de 30 minutos (estado órfão)
      const trintaMin = 30 * 60 * 1000;
      const travado = !progressoIg.iniciadoEm
        || (Date.now() - new Date(progressoIg.iniciadoEm).getTime()) > trintaMin;
      if (travado) {
        progressoIg.rodando   = false;
        progressoIg.pararLote = false;
        // Deixa cair para continuar o fluxo normal abaixo
      } else {
        return reply.code(409).send({
          success: false,
          error: {
            code: 'ALREADY_RUNNING',
            message: 'Enriquecimento Instagram já em andamento.',
            progresso: { processados: progressoIg.processados, total: progressoIg.total },
          },
        });
      }
    }
    const body = (request.body as Record<string, unknown>) || {};
    const lote             = Math.min(3, Math.max(1, parseInt(String(body.lote    || 2),  10) || 2));
    const apenasNaoAnalisados    = body.apenasNaoAnalisados !== false;
    const apenasHandleSemDados   = body.apenasHandleSemDados === true;
    const ignorarGoogle          = body.ignorarGoogle === true;
    const priorizarICP     = body.priorizarICP === true;
    const coletarPosts     = Math.min(50, Math.max(1, parseInt(String(body.coletarPosts    || 10), 10) || 10));
    const analisarArqPosts = Math.min(50, Math.max(1, parseInt(String(body.analisarArqPosts || 50), 10) || 50));
    const uf               = typeof body.uf === 'string' && body.uf.length === 2 ? body.uf : undefined;
    // Filtro por segmento — array opcional: ['marcenaria','arquiteto','industria']
    const segmentos = Array.isArray(body.segmentos)
      ? (body.segmentos as unknown[]).filter(s => typeof s === 'string') as string[]
      : undefined;
    // Flags de dados (default true — omitir = coletar tudo)
    const coletarPerfil      = body.coletarPerfil      !== false;
    const coletarPostagens   = body.coletarPostagens   !== false;
    const detectarArquitetos = body.detectarArquitetos !== false;

    try {
      await iniciarEnriquecimentoInstagramLote({
        lote,
        apenasNaoAnalisados,
        apenasHandleSemDados,
        ignorarGoogle,
        priorizarICP,
        coletarPosts,
        analisarArqPosts,
        uf,
        segmentos,
        coletarPerfil,
        coletarPostagens,
        detectarArquitetos,
      });

      reply.send({
        success: true,
        message: `Enriquecimento Instagram iniciado para ${progressoIg.total} empresa(s).`,
        data: {
          total: progressoIg.total,
          lote,
          apenasNaoAnalisados,
          priorizarICP,
          coletarPosts,
          analisarArqPosts,
          estimativa: `~${Math.round((progressoIg.total * 90) / 3600)}h`,
        },
      });
    } catch (e) {
      reply.code(500).send({
        success: false,
        error: { code: 'START_ERROR', message: (e as Error).message },
      });
    }
  });

  // ── POST /parar ─────────────────────────────────────────────
  app.post('/parar', async (_req, reply) => {
    if (!progressoIg.rodando) {
      return reply.code(409).send({
        success: false,
        error: { code: 'NOT_RUNNING', message: 'Nenhum lote em andamento.' },
      });
    }
    progressoIg.pararLote = true;
    reply.send({ success: true, message: 'Sinal de parada enviado. O lote será interrompido após a empresa atual.' });
  });

  // ── POST /reset ──────────────────────────────────────────────
  // Força reset do estado em memória (útil após crash ou reinício parcial)
  app.post('/reset', async (_req, reply) => {
    progressoIg.rodando    = false;
    progressoIg.pararLote  = false;
    reply.send({ success: true, message: 'Estado do enriquecimento Instagram resetado.' });
  });

  // ── POST /retry ──────────────────────────────────────────────
  app.post('/retry', async (_req, reply) => {
    if (progressoIg.rodando) {
      return reply.code(409).send({
        success: false,
        error: { code: 'ALREADY_RUNNING', message: 'Enriquecimento já em andamento.' },
      });
    }
    try {
      await reprocessarErrosIg();
      reply.send({ success: true, message: `Reprocessando ${progressoIg.total} empresa(s) com erro.` });
    } catch (e) {
      reply.code(400).send({ success: false, error: { code: 'RETRY_ERROR', message: (e as Error).message } });
    }
  });
};
