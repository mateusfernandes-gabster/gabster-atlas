/**
 * GABSTER ATLAS — Análise ICP dos Clientes HubSpot
 * Extrai padrões dos 302 clientes reais para construir o ICP data-driven.
 * Uso: node scripts/analisar-icp.js
 * Saída: icp-output.json (para geração do documento)
 */

import 'dotenv/config';
import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  console.log('\n================================================');
  console.log(' GABSTER ATLAS — Análise ICP');
  console.log('================================================\n');

  const client = await pool.connect();

  // ── 1. Overview geral ─────────────────────────────────────────
  const { rows: [overview] } = await client.query(`
    SELECT
      COUNT(*)                                            AS total,
      COUNT(*) FILTER (WHERE segmento = 'marcenaria')    AS marcenarias,
      COUNT(*) FILTER (WHERE segmento = 'arquiteto')     AS arquitetos,
      COUNT(*) FILTER (WHERE segmento = 'industria')     AS industrias,
      COUNT(*) FILTER (WHERE cnpj IS NOT NULL)                      AS com_cnpj,
      COUNT(*) FILTER (WHERE cnae_principal_codigo IS NOT NULL)     AS com_cnae,
      COUNT(*) FILTER (WHERE uf IS NOT NULL)                        AS com_uf,
      COUNT(*) FILTER (WHERE municipio IS NOT NULL)                 AS com_municipio
    FROM empresas
    WHERE fonte_origem = 'hubspot_clientes' AND deletado_em IS NULL
  `);

  // ── 2. Distribuição por UF ────────────────────────────────────
  const { rows: porUF } = await client.query(`
    SELECT uf, COUNT(*) AS n
    FROM empresas
    WHERE fonte_origem = 'hubspot_clientes'
      AND deletado_em IS NULL AND uf IS NOT NULL
    GROUP BY uf ORDER BY n DESC
  `);

  // ── 3. Top municípios ─────────────────────────────────────────
  const { rows: porMunicipio } = await client.query(`
    SELECT municipio, uf, COUNT(*) AS n
    FROM empresas
    WHERE fonte_origem = 'hubspot_clientes'
      AND deletado_em IS NULL AND municipio IS NOT NULL
    GROUP BY municipio, uf ORDER BY n DESC LIMIT 20
  `);

  // ── 4. CNAEs principais ───────────────────────────────────────
  const { rows: porCnae } = await client.query(`
    SELECT cnae_principal_codigo, COUNT(*) AS n
    FROM empresas
    WHERE fonte_origem = 'hubspot_clientes'
      AND deletado_em IS NULL AND cnae_principal_codigo IS NOT NULL
    GROUP BY cnae_principal_codigo ORDER BY n DESC
  `);

  // ── 5. Scores ─────────────────────────────────────────────────
  const { rows: scores } = await client.query(`
    SELECT
      COALESCE(s.classificacao, 'Sem score') AS classificacao,
      COUNT(*)                               AS n,
      AVG(s.score_geral::DECIMAL)            AS score_medio,
      AVG(s.score_estrutura::DECIMAL)        AS estrutura_medio,
      AVG(s.score_digital::DECIMAL)          AS digital_medio,
      AVG(s.score_relacionamento::DECIMAL)   AS rel_medio,
      AVG(s.score_potencial_gabster::DECIMAL) AS potencial_medio
    FROM empresas e
    LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
    WHERE e.fonte_origem = 'hubspot_clientes' AND e.deletado_em IS NULL
    GROUP BY s.classificacao
    ORDER BY score_medio DESC NULLS LAST
  `);

  // ── 6. Score geral stats ──────────────────────────────────────
  const { rows: [scoreStats] } = await client.query(`
    SELECT
      AVG(s.score_geral::DECIMAL)  AS media,
      MIN(s.score_geral::DECIMAL)  AS minimo,
      MAX(s.score_geral::DECIMAL)  AS maximo,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY s.score_geral::DECIMAL) AS mediana,
      PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY s.score_geral::DECIMAL) AS p75,
      PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY s.score_geral::DECIMAL) AS p25
    FROM empresas e
    JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
    WHERE e.fonte_origem = 'hubspot_clientes' AND e.deletado_em IS NULL
  `);

  // ── 7. Segmento x UF cruzamento ──────────────────────────────
  const { rows: segXuf } = await client.query(`
    SELECT segmento, uf, COUNT(*) AS n
    FROM empresas
    WHERE fonte_origem = 'hubspot_clientes'
      AND deletado_em IS NULL AND uf IS NOT NULL
    GROUP BY segmento, uf
    ORDER BY segmento, n DESC
  `);

  // ── 8. CSV completo das 302 empresas (com sócios) ────────────
  // Lógica: busca primariamente na RF por CNPJ. Para clientes HubSpot
  // sem match na RF, usa o registro próprio deles.
  const { rows: csv302 } = await client.query(`
    SELECT
      e.razao_social,
      e.nome_fantasia,
      e.cnpj,
      e.segmento,
      e.municipio,
      e.uf,
      e.logradouro,
      e.numero,
      e.complemento,
      e.bairro,
      e.cep,
      e.telefone,
      e.email,
      e.cnae_principal_codigo,
      e.cnae_principal_desc,
      e.situacao_cadastral,
      e.status_enriquecimento,
      e.porte,
      e.natureza_juridica,
      e.data_abertura,
      e.capital_social,
      e.prioridade,
      e.fonte_origem,
      COALESCE(s.classificacao, '') AS classificacao,
      e.criado_em,
      e.atualizado_em,
      -- Sócios (agregados como lista)
      (
        SELECT STRING_AGG(p.nome || COALESCE(' (' || ep.cargo || ')', ''), ' | ' ORDER BY p.nome)
        FROM empresa_pessoa ep
        JOIN pessoas p ON p.id = ep.pessoa_id
        WHERE ep.empresa_id = e.id AND ep.tipo_relacao = 'socio' AND ep.ativo = TRUE
      ) AS socios,
      -- Presença digital (enriquecimento futuro)
      pd.instagram_handle,
      pd.ig_seguidores,
      pd.ig_freq_posts,
      pd.site_possui,
      pd.site_url,
      pd.site_nivel,
      pd.arq_evidencia,
      pd.arq_score,
      -- Score calculado
      s.score_geral,
      s.score_estrutura,
      s.score_digital,
      s.score_relacionamento,
      s.score_potencial_gabster
    FROM empresas e
    LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
    LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
    WHERE e.fonte_origem = 'hubspot_clientes'
      AND e.deletado_em IS NULL
    ORDER BY s.score_geral::DECIMAL DESC NULLS LAST, e.razao_social
  `);

  // ── 9. Presença digital (dos que já foram enriquecidos) ───────
  const { rows: [digital] } = await client.query(`
    SELECT
      COUNT(pd.id)                                      AS com_pd,
      COUNT(*) FILTER (WHERE pd.ig_seguidores > 0)      AS com_ig,
      AVG(pd.ig_seguidores)                             AS ig_medio,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY pd.ig_seguidores) AS ig_mediana,
      COUNT(*) FILTER (WHERE pd.ig_seguidores > 10000)  AS ig_acima_10k,
      COUNT(*) FILTER (WHERE pd.site_possui = TRUE)     AS com_site,
      COUNT(*) FILTER (WHERE pd.arq_evidencia = TRUE)   AS com_arq
    FROM empresas e
    LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
    WHERE e.fonte_origem = 'hubspot_clientes' AND e.deletado_em IS NULL
  `);

  // ── 9. Lista das top 10 (maiores scores) ─────────────────────
  const { rows: top10 } = await client.query(`
    SELECT
      e.razao_social, e.nome_fantasia, e.municipio, e.uf,
      e.segmento, e.cnae_principal_codigo,
      s.score_geral, s.classificacao
    FROM empresas e
    LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
    WHERE e.fonte_origem = 'hubspot_clientes' AND e.deletado_em IS NULL
    ORDER BY s.score_geral::DECIMAL DESC NULLS LAST
    LIMIT 10
  `);

  client.release();
  await pool.end();

  // ── Montar resultado ──────────────────────────────────────────
  const resultado = {
    gerado_em:   new Date().toISOString(),
    overview,
    por_uf:      porUF,
    top_municipios: porMunicipio,
    por_cnae:    porCnae,
    scores_por_classificacao: scores,
    score_stats: scoreStats,
    segmento_x_uf: segXuf,
    digital,
    top10,
  };

  // ── Salvar JSON de análise ────────────────────────────────────
  resultado.csv302_count = csv302.length;
  const outPath = path.join(__dirname, '..', 'icp-output.json');
  fs.writeFileSync(outPath, JSON.stringify(resultado, null, 2), 'utf8');

  // ── Gerar CSV das 302 ─────────────────────────────────────────
  const csvHeaders = [
    'Razão Social', 'Nome Fantasia', 'CNPJ', 'Segmento',
    'Município', 'UF', 'Logradouro', 'Número', 'Complemento', 'Bairro', 'CEP',
    'Telefone', 'E-mail',
    'CNAE Principal', 'Descrição CNAE',
    'Situação Cadastral', 'Porte', 'Natureza Jurídica',
    'Data Abertura', 'Capital Social (R$)',
    'Sócios',
    'Classificação Gabster', 'Score Geral',
    'Score Estrutura', 'Score Digital',
    'Score Relacionamento', 'Score Potencial Gabster',
    'Instagram Handle', 'Seguidores IG', 'Freq. Posts IG',
    'Possui Site', 'URL Site', 'Nível Site',
    'Indício Arquitetos', 'Score Arquitetos',
    'Fonte Origem', 'Status Enriquecimento', 'Prioridade',
    'Criado Em', 'Atualizado Em',
  ];

  const escapeCsv = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (s.includes(';') || s.includes('"') || s.includes('\n')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  };

  const csvLines = [
    csvHeaders.join(';'),
    ...csv302.map(r => [
      r.razao_social, r.nome_fantasia, r.cnpj, r.segmento,
      r.municipio, r.uf,
      r.logradouro, r.numero, r.complemento, r.bairro, r.cep,
      r.telefone, r.email,
      r.cnae_principal_codigo, r.cnae_principal_desc,
      r.situacao_cadastral, r.porte, r.natureza_juridica,
      r.data_abertura ? String(r.data_abertura).slice(0,10) : '',
      r.capital_social ? Number(r.capital_social).toFixed(2) : '',
      r.socios || '',
      r.classificacao,
      r.score_geral              ? Number(r.score_geral).toFixed(2)              : '',
      r.score_estrutura          ? Number(r.score_estrutura).toFixed(2)          : '',
      r.score_digital            ? Number(r.score_digital).toFixed(2)            : '',
      r.score_relacionamento     ? Number(r.score_relacionamento).toFixed(2)     : '',
      r.score_potencial_gabster  ? Number(r.score_potencial_gabster).toFixed(2)  : '',
      r.instagram_handle, r.ig_seguidores, r.ig_freq_posts,
      r.site_possui != null ? (r.site_possui ? 'Sim' : 'Não') : '',
      r.site_url, r.site_nivel,
      r.arq_evidencia != null ? (r.arq_evidencia ? 'Sim' : 'Não') : '',
      r.arq_score,
      r.fonte_origem, r.status_enriquecimento, r.prioridade,
      r.criado_em     ? r.criado_em.toISOString().slice(0,10)     : '',
      r.atualizado_em ? r.atualizado_em.toISOString().slice(0,10) : '',
    ].map(escapeCsv).join(';'))
  ];

  const csvPath = path.join(__dirname, '..', 'clientes-hubspot-icp.csv');
  fs.writeFileSync(csvPath, '\uFEFF' + csvLines.join('\n'), 'utf8'); // BOM para Excel
  console.log(`✅ CSV gerado: clientes-hubspot-icp.csv (${csv302.length} linhas)`);

  // ── Print resumo no console ───────────────────────────────────
  console.log('📊 OVERVIEW');
  console.log(`   Total HubSpot:  ${overview.total}`);
  console.log(`   Marcenarias:    ${overview.marcenarias}`);
  console.log(`   Arquitetos:     ${overview.arquitetos}`);
  console.log(`   Indústrias:     ${overview.industrias}`);
  console.log(`   Com CNPJ:       ${overview.com_cnpj}`);
  console.log(`   Com CNAE:       ${overview.com_cnae}`);
  console.log(`   Com UF:         ${overview.com_uf}`);

  console.log('\n📍 TOP 10 ESTADOS');
  porUF.slice(0,10).forEach(r => console.log(`   ${r.uf}: ${r.n}`));

  console.log('\n🏙️  TOP 10 MUNICÍPIOS');
  porMunicipio.slice(0,10).forEach(r => console.log(`   ${r.municipio}/${r.uf}: ${r.n}`));

  console.log('\n🏭 CNAEs PRINCIPAIS');
  porCnae.forEach(r => console.log(`   ${r.cnae_principal_codigo}: ${r.n}`));

  if (scoreStats?.media) {
    console.log('\n📈 SCORES');
    console.log(`   Média:   ${Number(scoreStats.media).toFixed(2)}`);
    console.log(`   Mediana: ${Number(scoreStats.mediana).toFixed(2)}`);
    console.log(`   P25-P75: ${Number(scoreStats.p25).toFixed(2)} — ${Number(scoreStats.p75).toFixed(2)}`);
    console.log(`   Min/Max: ${Number(scoreStats.minimo).toFixed(2)} — ${Number(scoreStats.maximo).toFixed(2)}`);
  }

  console.log('\n🏆 TOP 10 CLIENTES (por score)');
  top10.forEach(r => console.log(
    `   ${(r.nome_fantasia || r.razao_social)?.slice(0,35).padEnd(35)} ${r.municipio || '?'}/${r.uf || '?'}  score:${Number(r.score_geral||0).toFixed(1)}`
  ));

  console.log(`\n✅ Dados salvos em: icp-output.json`);
  console.log('   Execute agora: node scripts/gerar-icp-doc.js\n');
}

main().catch(err => {
  console.error('[ERRO]', err.message);
  process.exit(1);
});
