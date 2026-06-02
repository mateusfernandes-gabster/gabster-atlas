/**
 * GABSTER ATLAS — Rotas de Enriquecimento via Google Search
 *
 * Endpoints:
 *   GET  /enriquecimento/stats              → resumo geral do enriquecimento
 *   GET  /enriquecimento/recentes           → últimas empresas enriquecidas
 *   GET  /enriquecimento/progresso          → status do lote em andamento
 *   POST /enriquecimento/empresa/:id        → enriquece uma empresa (síncrono)
 *   POST /enriquecimento/lote               → inicia enriquecimento em background
 */

import type { FastifyPluginAsync } from 'fastify';
import { pool } from '../db/index.js';
import {
  enriquecerEmpresaUnica,
  iniciarEnriquecimentoLote,
  reprocessarErrosGg,
  progresso,
} from '../agents/google-enrichment.agent.js';

export const enriquecimentoRoutes: FastifyPluginAsync = async (app) => {

  // ── GET /stats ──────────────────────────────────────────────
  app.get('/stats', async (request, reply) => {
    const { segmento } = (request.query as Record<string, string>);
    const segClause = segmento ? `AND e.segmento = '${segmento}'` : '';

    const { rows } = await pool.query(`
      SELECT
        COUNT(e.id)::int                                                        AS total,
        COUNT(pd.empresa_id)::int                                               AS com_presenca_digital,
        COUNT(pd.instagram_handle)::int                                         AS com_handle,
        COUNT(pd.ig_seguidores)::int                                            AS com_seguidores,
        COUNT(gd.empresa_id)::int                                               AS com_google,
        COUNT(gd.nota)::int                                                     AS com_nota,
        COUNT(gd.total_avaliacoes)::int                                         AS com_avaliacoes,
        COUNT(gd.telefone_mapa)::int                                            AS com_telefone_google,
        COUNT(gd.site_mapa)::int                                                AS com_site_google,
        ROUND(COUNT(gd.empresa_id)::numeric / NULLIF(COUNT(e.id),0) * 100, 1)  AS pct_enriquecidas
      FROM empresas e
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      LEFT JOIN google_data gd       ON gd.empresa_id = e.id
      WHERE e.deletado_em IS NULL ${segClause}
    `);

    // Por segmento
    const { rows: porSegmento } = await pool.query(`
      SELECT
        e.segmento,
        COUNT(e.id)::int            AS total,
        COUNT(gd.empresa_id)::int   AS enriquecidas,
        COUNT(pd.instagram_handle)::int AS com_instagram
      FROM empresas e
      LEFT JOIN google_data gd       ON gd.empresa_id = e.id
      LEFT JOIN presenca_digital pd  ON pd.empresa_id = e.id
      WHERE e.deletado_em IS NULL
      GROUP BY e.segmento
      ORDER BY total DESC
    `);

    reply.send({
      success: true,
      data: {
        geral: rows[0],
        porSegmento,
      },
    });
  });

  // ── GET /recentes ───────────────────────────────────────────
  app.get('/recentes', async (request, reply) => {
    const { limite = '30', segmento } = request.query as Record<string, string>;
    const lim = Math.min(200, Math.max(1, Number(limite)));
    const segClause = segmento ? `AND e.segmento = $2` : '';
    const params: unknown[] = segmento ? [lim, segmento] : [lim];

    const { rows } = await pool.query(`
      SELECT
        e.id,
        COALESCE(e.nome_fantasia, e.razao_social)  AS empresa,
        e.segmento,
        e.municipio,
        e.uf,
        pd.instagram_handle                         AS ig_handle,
        pd.ig_seguidores                            AS seguidores,
        gd.nota,
        gd.total_avaliacoes                         AS avaliacoes,
        gd.telefone_mapa,
        gd.site_mapa,
        gd.endereco_mapa,
        gd.coletado_em
      FROM empresas e
      JOIN google_data gd        ON gd.empresa_id = e.id
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      WHERE e.deletado_em IS NULL ${segClause}
      ORDER BY gd.coletado_em DESC
      LIMIT $1
    `, params);

    reply.send({
      success: true,
      total: rows.length,
      data: rows,
    });
  });

  // ── GET /progresso ──────────────────────────────────────────
  app.get('/progresso', async (_req, reply) => {
    const elapsed = progresso.iniciadoEm
      ? Math.round((Date.now() - progresso.iniciadoEm.getTime()) / 1000)
      : null;

    reply.send({
      success: true,
      data: {
        rodando:     progresso.rodando,
        total:       progresso.total,
        processados: progresso.processados,
        ok:          progresso.ok,
        erros:       progresso.erros,
        iniciadoEm:  progresso.iniciadoEm,
        elapsedSeg:  elapsed,
        percentual:  progresso.total > 0
          ? Math.round((progresso.processados / progresso.total) * 100)
          : 0,
      },
    });
  });

  // ── POST /empresa/:id ───────────────────────────────────────
  app.post('/empresa/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const { rows } = await pool.query(
      `SELECT id,
              COALESCE(nome_fantasia, razao_social) AS nome,
              COALESCE(municipio, '') AS cidade
       FROM empresas WHERE id = $1 AND deletado_em IS NULL`,
      [id],
    );

    if (!rows[0]) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Empresa não encontrada.' },
      });
    }

    try {
      const resultado = await enriquecerEmpresaUnica(
        rows[0] as { id: string; nome: string; cidade: string },
      );
      reply.send({ success: true, data: resultado });
    } catch (e) {
      reply.code(500).send({
        success: false,
        error: {
          code: 'ENRICHMENT_ERROR',
          message: (e as Error).message,
          hint: 'Verifique se o Playwright está instalado: npm install playwright && npx playwright install chromium',
        },
      });
    }
  });

  // ── POST /lote ──────────────────────────────────────────────
  app.post('/lote', async (request, reply) => {
    if (progresso.rodando) {
      return reply.code(409).send({
        success: false,
        error: {
          code: 'ALREADY_RUNNING',
          message: 'Enriquecimento em lote já está em andamento.',
          progresso: { processados: progresso.processados, total: progresso.total },
        },
      });
    }

    const body = (request.body as Record<string, unknown>) || {};
    const apenasVazios  = body.apenasVazios !== false;
    const lote          = Math.min(5, Math.max(1, Number(body.lote) || 3));
    const segmentos     = Array.isArray(body.segmentos) ? (body.segmentos as string[]) : undefined;
    const priorizarICP           = body.priorizarICP === true;
    const priorizarComInstagram  = body.priorizarComInstagram === true;
    const uf                     = typeof body.uf === 'string' && body.uf.length === 2 ? body.uf : undefined;
    // Flags de dados (default true)
    const coletarInstagram = body.coletarInstagram !== false;
    const coletarNota      = body.coletarNota      !== false;
    const coletarSite      = body.coletarSite      !== false;
    const coletarTelefone  = body.coletarTelefone  !== false;
    const coletarEndereco  = body.coletarEndereco  !== false;

    try {
      // Dispara em background — não bloqueia o response
      await iniciarEnriquecimentoLote({
        lote, apenasVazios, segmentos, priorizarICP, priorizarComInstagram, uf,
        coletarInstagram, coletarNota, coletarSite, coletarTelefone, coletarEndereco,
      });

      reply.send({
        success: true,
        message: `Enriquecimento iniciado para ${progresso.total} empresa(s)${priorizarICP ? ' (ordem ICP)' : ''}.`,
        data: {
          total: progresso.total,
          lote,
          apenasVazios,
          priorizarICP,
          segmentos: segmentos ?? 'todos',
          uf: uf ?? 'todos',
          estimativa: `~${Math.round((progresso.total / 3 * 45) / 3600)}h contínuas`,
        },
      });
    } catch (e) {
      reply.code(500).send({
        success: false,
        error: {
          code: 'START_ERROR',
          message: (e as Error).message,
          hint: 'npm install playwright && npx playwright install chromium',
        },
      });
    }
  });

  // ── POST /parar ─────────────────────────────────────────────
  app.post('/parar', async (_req, reply) => {
    if (!progresso.rodando) {
      return reply.code(409).send({
        success: false,
        error: { code: 'NOT_RUNNING', message: 'Nenhum lote em andamento.' },
      });
    }
    progresso.pararLote = true;
    reply.send({ success: true, message: 'Sinal de parada enviado. O lote será interrompido após a empresa atual.' });
  });

  // ── POST /retry ──────────────────────────────────────────────
  app.post('/retry', async (_req, reply) => {
    if (progresso.rodando) {
      return reply.code(409).send({
        success: false,
        error: { code: 'ALREADY_RUNNING', message: 'Enriquecimento já em andamento.' },
      });
    }
    try {
      await reprocessarErrosGg();
      reply.send({ success: true, message: `Reprocessando ${progresso.total} empresa(s) com erro.` });
    } catch (e) {
      reply.code(400).send({ success: false, error: { code: 'RETRY_ERROR', message: (e as Error).message } });
    }
  });
};
