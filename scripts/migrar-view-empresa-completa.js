/**
 * Migração: Recria a view empresa_completa para incluir icp_score e icp_label
 *
 * Execute: node scripts/migrar-view-empresa-completa.js
 *
 * Necessário porque o PostgreSQL expande `e.*` no momento da criação da view.
 * Quando as colunas icp_score / icp_label foram adicionadas via ALTER TABLE,
 * a view precisou ser recriada para incluí-las.
 */

import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

console.log('🔧  Recriando view empresa_completa...');

// DROP CASCADE é necessário porque CREATE OR REPLACE VIEW não pode alterar
// a ordem/nomes das colunas quando e.* foi expandida na versão anterior.
await pool.query(`DROP VIEW IF EXISTS empresa_completa CASCADE`);
console.log('   View antiga removida.\n');

await pool.query(`
  CREATE VIEW empresa_completa AS
  SELECT
    e.*,
    s.score_geral,
    s.score_estrutura,
    s.score_digital,
    s.score_relacionamento,
    s.score_potencial_gabster,
    s.classificacao,
    s.breakdown AS score_breakdown,
    pd.instagram_handle,
    pd.ig_seguidores,
    pd.ig_freq_posts,
    pd.ig_tipo_conteudo,
    pd.site_possui,
    pd.site_nivel,
    pd.arq_evidencia,
    pd.arq_score,
    gd.nota              AS google_nota,
    gd.total_avaliacoes  AS google_avaliacoes,
    gd.palavras_chave    AS google_palavras,
    (
      SELECT COUNT(*) FROM relacionamentos r
      WHERE r.empresa_id = e.id AND r.ativo = TRUE
    ) AS total_arquitetos_relacionados,
    (
      SELECT array_agg(t.nome) FROM empresa_tags et
      JOIN tags t ON t.id = et.tag_id
      WHERE et.empresa_id = e.id
    ) AS tags
  FROM empresas e
  LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
  LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
  LEFT JOIN google_data gd ON gd.empresa_id = e.id
  WHERE e.deletado_em IS NULL;
`);

console.log('✅  View empresa_completa recriada com sucesso.');
console.log('   Agora inclui: icp_score, icp_label e todos os demais campos de empresas.\n');

// Verificar que as colunas estão presentes
const check = await pool.query(`
  SELECT column_name
  FROM information_schema.columns
  WHERE table_name = 'empresa_completa'
    AND column_name IN ('icp_score', 'icp_label', 'porte', 'data_abertura', 'capital_social')
  ORDER BY column_name
`);

const cols = check.rows.map(r => r.column_name);
const ok = ['icp_label', 'icp_score'].every(c => cols.includes(c));

if (ok) {
  console.log('✅  Colunas confirmadas na view:', cols.join(', '));
} else {
  console.warn('⚠️  Colunas icp_score/icp_label ainda não aparecem na view.');
  console.warn('   Verifique se o script calcular-icp.js foi executado antes.');
  console.warn('   Execute: node scripts/calcular-icp.js');
}

await pool.end();
