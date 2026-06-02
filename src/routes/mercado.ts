import type { FastifyPluginAsync } from 'fastify';

export const mercadoRoutes: FastifyPluginAsync = async (app) => {

  // GET /mercado?uf=PR&municipio=Curitiba
  app.get('/', async (request, reply) => {
    const { uf, municipio } = request.query as { uf?: string; municipio?: string };
    const { pool } = await import('../db/index.js');

    let query = `SELECT * FROM mercado_indices WHERE 1=1`;
    const params: unknown[] = [];
    let p = 1;

    if (uf)        { query += ` AND uf = $${p++}`;              params.push(uf.toUpperCase()); }
    if (municipio) { query += ` AND municipio ILIKE $${p++}`;   params.push(`%${municipio}%`); }

    query += ` ORDER BY total_empresas DESC`;
    const result = await pool.query(query, params);
    reply.send({ success: true, data: result.rows });
  });

  // POST /mercado/recalcular — recalcula todos os índices
  app.post('/recalcular', async (request, reply) => {
    const { pool } = await import('../db/index.js');

    await pool.query(`
      INSERT INTO mercado_indices (uf, municipio, num_marcenarias, num_arquitetos, num_industrias, total_empresas, indice_pressao, classificacao)
      SELECT
        e.uf,
        e.municipio,
        COUNT(*) FILTER (WHERE e.segmento = 'marcenaria')::int,
        COUNT(*) FILTER (WHERE e.segmento = 'arquiteto')::int,
        COUNT(*) FILTER (WHERE e.segmento = 'industria')::int,
        COUNT(*)::int,
        CASE
          WHEN COUNT(*) FILTER (WHERE e.segmento = 'marcenaria') > 0
          THEN ROUND((COUNT(*) FILTER (WHERE e.segmento = 'arquiteto')::numeric /
               COUNT(*) FILTER (WHERE e.segmento = 'marcenaria')), 3)
          ELSE 0
        END,
        CASE
          WHEN COUNT(*) FILTER (WHERE e.segmento = 'arquiteto') >
               COUNT(*) FILTER (WHERE e.segmento = 'marcenaria') * 1.5 THEN 'Alta_Demanda'
          WHEN COUNT(*) FILTER (WHERE e.segmento = 'arquiteto') <
               COUNT(*) FILTER (WHERE e.segmento = 'marcenaria') * 0.5 THEN 'Alta_Oferta'
          ELSE 'Equilibrado'
        END
      FROM empresas e
      WHERE e.deletado_em IS NULL AND e.uf IS NOT NULL AND e.municipio IS NOT NULL
      GROUP BY e.uf, e.municipio
      ON CONFLICT (uf, COALESCE(municipio, '')) DO UPDATE SET
        num_marcenarias = EXCLUDED.num_marcenarias,
        num_arquitetos  = EXCLUDED.num_arquitetos,
        num_industrias  = EXCLUDED.num_industrias,
        total_empresas  = EXCLUDED.total_empresas,
        indice_pressao  = EXCLUDED.indice_pressao,
        classificacao   = EXCLUDED.classificacao,
        calculado_em    = NOW()
    `);

    reply.send({ success: true, message: 'Índices de mercado recalculados.' });
  });
};
