import type { FastifyPluginAsync } from 'fastify';
import { calcularScore } from '../services/score.service.js';

export const scoresRoutes: FastifyPluginAsync = async (app) => {

  // GET /scores/:empresa_id
  app.get('/:empresa_id', async (request, reply) => {
    const { empresa_id } = request.params as { empresa_id: string };
    const { pool } = await import('../db/index.js');

    const result = await pool.query(
      `SELECT * FROM scores WHERE empresa_id = $1 AND ativo = TRUE`, [empresa_id]
    );
    reply.send({ success: true, data: result.rows[0] || null });
  });

  // GET /scores/:empresa_id/historico
  app.get('/:empresa_id/historico', async (request, reply) => {
    const { empresa_id } = request.params as { empresa_id: string };
    const { pool } = await import('../db/index.js');

    const result = await pool.query(
      `SELECT * FROM scores WHERE empresa_id = $1 ORDER BY calculado_em DESC`, [empresa_id]
    );
    reply.send({ success: true, data: result.rows });
  });

  // POST /scores/recalcular/:id — empresa específica
  app.post('/recalcular/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await calcularScore(id);
    reply.send({ success: true, message: 'Score recalculado com sucesso.' });
  });

  // POST /scores/recalcular — toda a base (job assíncrono em lotes paralelos)
  // Query param: apenas_sem_score=true → só empresas sem score ativo (padrão: todas)
  // Query param: lote=N → tamanho do lote paralelo (padrão: 20)
  app.post('/recalcular', async (request, reply) => {
    const { pool } = await import('../db/index.js');
    const { apenas_sem_score, lote: loteParam } = request.query as { apenas_sem_score?: string; lote?: string };
    const apenasNovos = apenas_sem_score === 'true';
    const tamanhoLote = Math.min(50, Math.max(1, Number(loteParam) || 20));

    const sql = apenasNovos
      ? `SELECT e.id FROM empresas e
         WHERE e.deletado_em IS NULL
           AND NOT EXISTS (SELECT 1 FROM scores s WHERE s.empresa_id = e.id AND s.ativo = TRUE)`
      : `SELECT id FROM empresas WHERE deletado_em IS NULL`;

    const result = await pool.query(sql);
    const ids: string[] = result.rows.map((r: { id: string }) => r.id);

    const startedAt = Date.now();
    console.log(`[scores] Recálculo iniciado: ${ids.length} empresas, lotes de ${tamanhoLote}`);

    // Processa em background sem bloquear o response
    setImmediate(async () => {
      let ok = 0, erros = 0;
      for (let i = 0; i < ids.length; i += tamanhoLote) {
        const lote = ids.slice(i, i + tamanhoLote);
        await Promise.all(lote.map(async id => {
          try { await calcularScore(id); ok++; }
          catch { erros++; }
        }));
        // Log de progresso a cada 500 empresas
        if ((i + tamanhoLote) % 500 < tamanhoLote) {
          const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
          console.log(`[scores] ${Math.min(i + tamanhoLote, ids.length)}/${ids.length} — ${elapsed}s — ok:${ok} erros:${erros}`);
        }
      }
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`[scores] ✓ Concluído em ${elapsed}s — ok:${ok} erros:${erros}`);
    });

    reply.send({
      success: true,
      message: `Recálculo iniciado para ${ids.length} empresas (lotes de ${tamanhoLote}).`,
      data: { total: ids.length, tamanho_lote: tamanhoLote, apenas_sem_score: apenasNovos },
    });
  });

  // GET /scores/config
  app.get('/config', async (request, reply) => {
    const { pool } = await import('../db/index.js');
    const result = await pool.query(`SELECT * FROM score_config WHERE ativo = TRUE`);
    reply.send({ success: true, data: result.rows[0] });
  });

  // PATCH /scores/config
  app.patch('/config', async (request, reply) => {
    const body = request.body as { pesos: Record<string, number> };
    const { pool } = await import('../db/index.js');

    await pool.query(`UPDATE score_config SET ativo = FALSE WHERE ativo = TRUE`);
    const result = await pool.query(
      `INSERT INTO score_config (versao, ativo, pesos, criado_por) VALUES ($1, TRUE, $2, $3) RETURNING *`,
      [`v${Date.now()}`, JSON.stringify(body.pesos), null]
    );
    reply.send({ success: true, data: result.rows[0] });
  });
};
