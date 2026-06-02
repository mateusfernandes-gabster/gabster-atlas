import type { FastifyPluginAsync } from 'fastify';
import { pool } from '../db/index.js';
import {
  iniciarEnriquecimentoCauLote,
  pararLoteCau,
  progressoCau,
  buscarCau,
  fecharBrowserCau,
} from '../agents/cau-agent.js';
import { chromium } from 'playwright';

export const cauRoutes: FastifyPluginAsync = async (app) => {

  // ── GET /cau/progresso ─────────────────────────────────────
  app.get('/progresso', async (_req, reply) => {
    reply.send({ success: true, data: progressoCau });
  });

  // ── GET /cau/stats ─────────────────────────────────────────
  app.get('/stats', async (_req, reply) => {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*)                                          AS total_arquitetos,
        COUNT(cau_verificado_em)                         AS verificados,
        COUNT(cau_numero)                                AS com_registro,
        COUNT(*) FILTER (WHERE cau_situacao ILIKE '%ativo%')   AS ativos,
        COUNT(*) FILTER (WHERE cau_situacao ILIKE '%suspen%')  AS suspensos,
        COUNT(*) FILTER (WHERE cau_situacao ILIKE '%cancel%')  AS cancelados
      FROM pessoas
      WHERE tipo = 'arquiteto' AND deletado_em IS NULL
    `);
    reply.send({ success: true, data: rows[0] });
  });

  // ── POST /cau/lote ─────────────────────────────────────────
  app.post('/lote', async (request, reply) => {
    if (progressoCau.rodando) {
      return reply.code(409).send({
        success: false,
        error: { code: 'ALREADY_RUNNING', message: 'Agente CAU já em andamento.' },
      });
    }
    const body = (request.body as Record<string, unknown>) || {};
    const lote              = Math.min(3, Math.max(1, Number(body.lote) || 2));
    const uf                = typeof body.uf === 'string' ? body.uf : undefined;
    const apenasNaoVerificados = body.apenasNaoVerificados !== false;

    try {
      await iniciarEnriquecimentoCauLote({ lote, uf, apenasNaoVerificados });
      reply.send({
        success: true,
        message: `Enriquecimento CAU iniciado para ${progressoCau.total} arquiteto(s).`,
        data: { total: progressoCau.total, lote, uf: uf ?? 'todos' },
      });
    } catch (e) {
      reply.code(500).send({ success: false, error: { message: (e as Error).message } });
    }
  });

  // ── POST /cau/parar ────────────────────────────────────────
  app.post('/parar', async (_req, reply) => {
    await pararLoteCau();
    reply.send({ success: true, message: 'Parada solicitada.' });
  });

  // ── POST /cau/pessoa/:id ───────────────────────────────────
  // Busca CAU de uma pessoa específica (busca síncrona)
  app.post('/pessoa/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { rows } = await pool.query(
      `SELECT p.id, p.nome, COALESCE(p.cau_uf, e.uf) AS uf, e.municipio
       FROM pessoas p
       LEFT JOIN relacionamentos r ON r.arquiteto_id = p.id AND r.ativo = TRUE
       LEFT JOIN empresas e ON e.id = r.empresa_id
       WHERE p.id = $1
       LIMIT 1`,
      [id],
    );
    if (!rows[0]) return reply.code(404).send({ success: false, error: { message: 'Pessoa não encontrada.' } });

    const browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ locale: 'pt-BR' });
    try {
      const registro = await buscarCau(ctx, rows[0].nome, rows[0].uf || 'SP', rows[0].municipio);
      if (registro) {
        await pool.query(
          `UPDATE pessoas SET cau_numero=$2, cau_situacao=$3, cau_uf=$4, cau_especialidade=$5, cau_verificado_em=NOW(), atualizado_em=NOW() WHERE id=$1`,
          [id, registro.numeroRegistro, registro.situacao, registro.uf?.slice(0, 2), registro.especialidades.join(', ') || null],
        );
      } else {
        await pool.query(`UPDATE pessoas SET cau_verificado_em=NOW() WHERE id=$1`, [id]);
      }
      reply.send({ success: true, data: registro });
    } finally {
      await ctx.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  });
};
