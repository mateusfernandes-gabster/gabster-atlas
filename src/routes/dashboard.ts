import type { FastifyPluginAsync } from 'fastify';

export const dashboardRoutes: FastifyPluginAsync = async (app) => {

  // GET /dashboard/kpis
  app.get('/kpis', async (request, reply) => {
    const { pool } = await import('../db/index.js');

    const result = await pool.query(`
      SELECT
        COUNT(e.id)::int                                                  AS total_empresas,
        COUNT(e.id) FILTER (WHERE e.segmento = 'marcenaria')::int         AS total_marcenarias,
        COUNT(e.id) FILTER (WHERE e.segmento = 'arquiteto')::int          AS total_arquitetos,
        COUNT(e.id) FILTER (WHERE e.segmento = 'industria')::int          AS total_industrias,
        ROUND(AVG(e.icp_score)::numeric, 2)                               AS score_medio,
        COUNT(e.id) FILTER (WHERE e.icp_score >= 7)::int                  AS alto_potencial,
        COUNT(e.id) FILTER (WHERE e.icp_label = 'Referência')::int        AS referencias,
        COUNT(e.id) FILTER (WHERE e.icp_label IN ('Evoluído','Referência'))::int AS alto_icp,
        COUNT(pd.id) FILTER (WHERE pd.arq_evidencia = TRUE)::int          AS trabalha_arquitetos
      FROM empresas e
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      WHERE e.deletado_em IS NULL
    `);

    reply.send({ success: true, data: result.rows[0] });
  });

  // GET /dashboard/distribuicao
  app.get('/distribuicao', async (request, reply) => {
    const { pool } = await import('../db/index.js');

    const [porSegmento, porUF, porClassificacao] = await Promise.all([
      pool.query(`
        SELECT segmento as name, COUNT(*)::int as value
        FROM empresas WHERE deletado_em IS NULL
        GROUP BY segmento ORDER BY value DESC
      `),
      pool.query(`
        SELECT uf as name, COUNT(*)::int as value
        FROM empresas WHERE deletado_em IS NULL AND uf IS NOT NULL
        GROUP BY uf ORDER BY value DESC LIMIT 15
      `),
      pool.query(`
        SELECT s.classificacao as name, COUNT(*)::int as value
        FROM scores s JOIN empresas e ON e.id = s.empresa_id
        WHERE s.ativo = TRUE AND e.deletado_em IS NULL
        GROUP BY s.classificacao ORDER BY value DESC
      `),
    ]);

    reply.send({
      success: true,
      data: {
        por_segmento:     porSegmento.rows,
        por_uf:           porUF.rows,
        por_classificacao: porClassificacao.rows,
      },
    });
  });

  // GET /dashboard/mapa — dados para o BrazilMap
  // Query param: incluir_mei=true (padrão: false — MEIs excluídos por padrão)
  // Retorna contagens separadas por segmento para que o mapa exiba dados reais
  // em cada aba (Marcenarias / Indústrias / Arquitetos) sem misturar categorias.
  app.get('/mapa', async (request, reply) => {
    const { pool } = await import('../db/index.js');
    const { incluir_mei } = request.query as { incluir_mei?: string };
    const incluirMei = incluir_mei === 'true';

    const result = await pool.query(`
      SELECT
        e.uf,
        COUNT(e.id)::int                                                        AS total,
        COUNT(e.id) FILTER (WHERE e.segmento = 'marcenaria')::int               AS marcenarias,
        COUNT(e.id) FILTER (WHERE e.segmento = 'industria')::int                AS industrias,
        COUNT(e.id) FILTER (WHERE e.segmento = 'arquiteto')::int                AS arquitetos,
        ROUND(AVG(e.icp_score)::numeric, 2)                                     AS score_medio,
        COUNT(e.id) FILTER (WHERE e.icp_score >= 7)::int                        AS alto_potencial,
        COUNT(e.id) FILTER (WHERE e.segmento = 'marcenaria' AND e.icp_score >= 7)::int AS marcenarias_alto_potencial,
        mi.indice_pressao,
        mi.classificacao                                                         AS pressao_mercado
      FROM empresas e
      LEFT JOIN mercado_indices mi ON mi.uf = e.uf AND mi.municipio IS NULL
      WHERE e.deletado_em IS NULL
        AND e.uf IS NOT NULL
        AND ($1 OR COALESCE(e.porte, '') != 'MEI')
      GROUP BY e.uf, mi.indice_pressao, mi.classificacao
      ORDER BY marcenarias DESC
    `, [incluirMei]);

    reply.send({ success: true, data: result.rows });
  });

  // GET /dashboard/insights — insights automáticos
  app.get('/insights', async (request, reply) => {
    const { pool } = await import('../db/index.js');

    const [top, regioes, crescimento] = await Promise.all([
      pool.query(`
        SELECT e.nome_fantasia, e.municipio, e.uf, s.score_geral, s.classificacao
        FROM empresas e JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
        WHERE e.deletado_em IS NULL AND s.score_geral >= 8
        ORDER BY s.score_geral DESC LIMIT 3
      `),
      pool.query(`
        SELECT e.municipio, e.uf, COUNT(*)::int as total, AVG(s.score_geral)::numeric as score_medio
        FROM empresas e JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
        WHERE e.deletado_em IS NULL
        GROUP BY e.municipio, e.uf ORDER BY score_medio DESC LIMIT 3
      `),
      pool.query(`
        SELECT COUNT(*)::int as novas_semana
        FROM empresas WHERE criado_em > NOW() - INTERVAL '7 days' AND deletado_em IS NULL
      `),
    ]);

    const insights = [];

    if (top.rows.length > 0) {
      insights.push({
        tipo: 'opportunity',
        texto: `${top.rows.length} empresa(s) com score acima de 8.0 — prontas para abordagem comercial`,
        dados: top.rows,
      });
    }

    if (regioes.rows.length > 0) {
      const r = regioes.rows[0];
      insights.push({
        tipo: 'insight',
        texto: `${r.municipio}/${r.uf} concentra as empresas com maior score médio (${Number(r.score_medio).toFixed(1)})`,
        dados: regioes.rows,
      });
    }

    if (crescimento.rows[0]?.novas_semana > 0) {
      insights.push({
        tipo: 'info',
        texto: `${crescimento.rows[0].novas_semana} novas empresas adicionadas nos últimos 7 dias`,
      });
    }

    reply.send({ success: true, data: insights });
  });
};
