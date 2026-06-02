/**
 * taggear-clubcasa.ts
 *
 * Cria a tag "(Club&Casa)" e a aplica em todas as empresas que foram
 * importadas via planilha do Club&Casa Design.
 *
 * Identificação: empresas com fonte_origem ILIKE '%club%casa%'
 *                OU com timeline_eventos cuja descricao ILIKE '%club%casa%'
 *
 * Uso:
 *   npx tsx scripts/taggear-clubcasa.ts          # dry-run
 *   npx tsx scripts/taggear-clubcasa.ts --apply  # aplica
 */

import 'dotenv/config';
import { pool } from '../src/db/index.js';

const APLICAR = process.argv.includes('--apply');
const TAG_NOME = '(Club&Casa)';
const TAG_COR  = '#7C3AED';  // roxo — identidade do Club&Casa Design

async function main() {
  console.log(`\n🏷️  Tag: "${TAG_NOME}"`);
  console.log(`🔧 Modo: ${APLICAR ? '✅ APLICAR' : '🔵 DRY-RUN (use --apply para salvar)'}\n`);

  // ── 1. Encontra todas as empresas Club&Casa ──────────────────
  const { rows: candidatas } = await pool.query<{
    id: string;
    nome: string;
    fonte_origem: string | null;
    via: string;
  }>(`
    SELECT DISTINCT
      e.id,
      COALESCE(e.nome_fantasia, e.razao_social) AS nome,
      e.fonte_origem,
      CASE
        WHEN e.fonte_origem ILIKE '%club%casa%' THEN 'fonte_origem'
        ELSE 'timeline'
      END AS via
    FROM empresas e
    WHERE e.deletado_em IS NULL
      AND (
        e.fonte_origem ILIKE '%club%casa%'
        OR EXISTS (
          SELECT 1 FROM timeline_eventos te
          WHERE te.entidade_id = e.id
            AND te.descricao   ILIKE '%club%casa%'
        )
      )
    ORDER BY nome
  `);

  if (candidatas.length === 0) {
    console.log('⚠️  Nenhuma empresa encontrada com referência a "Club&Casa".');
    console.log('   Verifique o valor exato de fonte_origem usado na importação.');

    // Mostra valores distintos de fonte_origem para ajudar o diagnóstico
    const { rows: fontes } = await pool.query(`
      SELECT DISTINCT fonte_origem, COUNT(*)::int AS qtd
      FROM empresas
      WHERE deletado_em IS NULL
        AND fonte_origem IS NOT NULL
        AND fonte_origem <> 'planilha_importada'
      GROUP BY fonte_origem
      ORDER BY qtd DESC
      LIMIT 20
    `);
    if (fontes.length > 0) {
      console.log('\n📋 Valores de fonte_origem no banco (para referência):');
      for (const f of fontes) {
        console.log(`   "${f.fonte_origem}"  (${f.qtd} empresas)`);
      }
    }
    await pool.end();
    return;
  }

  console.log(`📊 Encontradas ${candidatas.length} empresa(s) Club&Casa:\n`);
  for (const e of candidatas) {
    console.log(`   [${e.via.padEnd(12)}] ${e.nome}`);
  }

  if (!APLICAR) {
    console.log('\n💡 Para aplicar, rode com --apply');
    await pool.end();
    return;
  }

  // ── 2. Cria (ou reutiliza) a tag "(Club&Casa)" ───────────────
  const { rows: tagRows } = await pool.query<{ id: string }>(`
    INSERT INTO tags (nome, cor, sistema)
    VALUES ($1, $2, FALSE)
    ON CONFLICT (nome) DO UPDATE SET cor = EXCLUDED.cor
    RETURNING id
  `, [TAG_NOME, TAG_COR]);

  const tagId = tagRows[0].id;
  console.log(`\n✅ Tag "${TAG_NOME}" (id: ${tagId})`);

  // ── 3. Aplica a tag em todas as empresas ─────────────────────
  const ids = candidatas.map(e => e.id);

  const { rowCount } = await pool.query(`
    INSERT INTO empresa_tags (empresa_id, tag_id, criado_por)
    SELECT unnest($1::uuid[]), $2, 'script_clubcasa'
    ON CONFLICT (empresa_id, tag_id) DO NOTHING
  `, [ids, tagId]);

  console.log(`✅ Tag aplicada em ${rowCount} empresa(s) (${ids.length - (rowCount ?? 0)} já tinham)\n`);

  await pool.end();
}

main().catch(err => {
  console.error('❌ Erro:', err.message);
  process.exit(1);
});
