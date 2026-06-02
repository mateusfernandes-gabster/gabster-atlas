import type { FastifyPluginAsync } from 'fastify';

// Mapeamento de campo_id → expressão SQL
const CAMPO_SQL: Record<string, string> = {
  razao_social:          'e.razao_social',
  nome_fantasia:         'COALESCE(e.nome_fantasia, e.razao_social) AS nome_fantasia',
  cnpj:                  'e.cnpj',
  segmento:              'e.segmento',
  porte:                 'e.porte',
  situacao_cadastral:    'e.situacao_cadastral',
  data_abertura:         'e.data_abertura',
  capital_social:        'e.capital_social',
  natureza_juridica:     'e.natureza_juridica',
  cnae_principal:        'CONCAT(e.cnae_principal_codigo, \' — \', e.cnae_principal_desc) AS cnae_principal',
  email:                 'e.email',
  telefone:              'e.telefone',
  site_url:              'e.site_url',
  municipio:             'e.municipio',
  uf:                    'e.uf',
  logradouro:            'e.logradouro',
  bairro:                'e.bairro',
  cep:                   'e.cep',
  score_geral:           'COALESCE(s.score_geral, e.icp_score) AS score_geral',
  classificacao:         'COALESCE(s.classificacao, e.icp_label) AS classificacao',
  score_estrutura:       's.score_estrutura',
  score_digital:         's.score_digital',
  score_relacionamento:  's.score_relacionamento',
  instagram_handle:      'pd.instagram_handle',
  ig_seguidores:         'pd.ig_seguidores',
  ig_bio:                'pd.ig_bio',
  site_possui:           'pd.site_possui',
  google_nota:           'gd.nota AS google_nota',
  google_avaliacoes:     'gd.total_avaliacoes AS google_avaliacoes',
  arq_evidencia:         'pd.arq_evidencia',
  arq_handles:           'ARRAY_TO_STRING(pd.arq_handles, \';\') AS arq_handles',
  total_arquitetos:      '(SELECT COUNT(*) FROM relacionamentos r WHERE r.empresa_id = e.id AND r.ativo = TRUE) AS total_arquitetos',
  status_enriquecimento: 'e.status_enriquecimento',
  fonte_origem:          'e.fonte_origem',
  criado_em:             'e.criado_em',
  atualizado_em:         'e.atualizado_em',
};

export const exportarRoutes: FastifyPluginAsync = async (app) => {

  // GET /exportar/empresas?campos=razao_social,cnpj,...&q=...&uf=...
  app.get('/empresas', async (request, reply) => {
    const { pool } = await import('../db/index.js');
    const q = request.query as Record<string, string>;

    // Campos selecionados
    const camposReq = q.campos ? q.campos.split(',').filter(c => CAMPO_SQL[c]) : Object.keys(CAMPO_SQL);
    const selectExprs = camposReq.map(c => CAMPO_SQL[c]);

    // Filtros (reutiliza a mesma lógica da rota /empresas)
    const conditions: string[] = ['e.deletado_em IS NULL'];
    const params: unknown[] = [];
    let p = 1;

    if (q.q)             { conditions.push(`(e.nome_fantasia ILIKE $${p} OR e.razao_social ILIKE $${p} OR e.cnpj ILIKE $${p})`); params.push(`%${q.q}%`); p++; }
    if (q.segmento)      { conditions.push(`e.segmento = $${p++}`); params.push(q.segmento); }
    if (q.uf)            { conditions.push(`e.uf = $${p++}`); params.push(q.uf.toUpperCase()); }
    if (q.municipio)     { conditions.push(`e.municipio ILIKE $${p++}`); params.push(`%${q.municipio}%`); }
    if (q.classificacao) { conditions.push(`e.icp_label = $${p++}`); params.push(q.classificacao); }
    if (q.porte)         { conditions.push(`e.porte = ANY($${p++}::text[])`); params.push(q.porte.split(',')); }
    if (q.score_min)     { conditions.push(`COALESCE(s.score_geral, e.icp_score) >= $${p++}`); params.push(Number(q.score_min)); }
    if (q.arq_indicio === 'true')    { conditions.push(`pd.arq_evidencia = TRUE`); }
    if (q.com_instagram === 'true')  { conditions.push(`pd.instagram_handle IS NOT NULL`); }

    const limit = Math.min(100_000, Number(q.limit) || 50_000);

    const result = await pool.query(`
      SELECT ${selectExprs.join(', ')}
      FROM empresas e
      LEFT JOIN scores s           ON s.empresa_id = e.id AND s.ativo = TRUE
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      LEFT JOIN google_data gd      ON gd.empresa_id = e.id
      WHERE ${conditions.join(' AND ')}
      ORDER BY COALESCE(s.score_geral, e.icp_score) DESC NULLS LAST
      LIMIT ${limit}
    `, params);

    const rows = result.rows;
    if (rows.length === 0) {
      reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="gabster-atlas-${Date.now()}.csv"`)
        .send('');
      return;
    }

    // Gera CSV com BOM UTF-8 para abrir corretamente no Excel
    const BOM = '﻿';
    const headers = Object.keys(rows[0]).join(';');
    const csvRows = rows.map(row =>
      Object.values(row).map(v => {
        const s = String(v ?? '').replace(/"/g, '""').replace(/\n/g, ' ');
        return `"${s}"`;
      }).join(';')
    );
    const csv = BOM + [headers, ...csvRows].join('\n');

    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="gabster-atlas-${Date.now()}.csv"`)
      .send(csv);
  });

  // POST mantido para retrocompatibilidade
  app.post('/empresas', async (request, reply) => {
    reply.redirect(307, `/api/v1/exportar/empresas`);
  });
};
