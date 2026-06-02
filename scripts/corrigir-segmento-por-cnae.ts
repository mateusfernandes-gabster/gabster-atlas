/**
 * corrigir-segmento-por-cnae.ts
 *
 * Corrige empresas que estão com segmento='outro' (ou errado) mas têm um
 * cnae_principal_codigo que deixa claro o segmento correto.
 *
 * Uso:
 *   npx tsx scripts/corrigir-segmento-por-cnae.ts          # dry-run (só mostra o que faria)
 *   npx tsx scripts/corrigir-segmento-por-cnae.ts --apply  # aplica as correções
 */

import 'dotenv/config';
import { pool } from '../src/db/index.js';

const APLICAR = process.argv.includes('--apply');

// ─── Mapeamento CNAE → segmento ───────────────────────────────
// Chave: primeiros 5 ou 7 dígitos do CNAE (sem pontuação)
const CNAE_MAP: Record<string, 'marcenaria' | 'arquiteto' | 'industria'> = {
  // Arquitetura e urbanismo
  '7111100': 'arquiteto',
  '71111':   'arquiteto',
  '7112000': 'arquiteto',   // engenharia / consultorias técnicas (inclui escritórios de arq.)
  '71120':   'arquiteto',

  // Fabricação de móveis
  '3101200': 'marcenaria',
  '31012':   'marcenaria',
  '3102100': 'marcenaria',
  '31021':   'marcenaria',
  '3103900': 'marcenaria',
  '31039':   'marcenaria',

  // Artefatos / beneficiamento de madeira relacionado a móveis
  '1622699': 'marcenaria',
  '16226':   'marcenaria',
  '1629301': 'marcenaria',
  '16293':   'marcenaria',

  // Comércio de móveis
  '4754701': 'marcenaria',
  '47547':   'marcenaria',
  '4744002': 'marcenaria',
  '47440':   'marcenaria',

  // Indústria madeireira / painéis
  '1610203': 'industria',
  '16102':   'industria',
  '1621800': 'industria',
  '16218':   'industria',
  '1623400': 'industria',
  '16234':   'industria',
  '1629302': 'industria',
  '3329501': 'industria',
  '33295':   'industria',
};

function segmentoPorCnae(cnae: string | null): 'marcenaria' | 'arquiteto' | 'industria' | null {
  if (!cnae) return null;
  const norm = cnae.replace(/[^0-9]/g, '');
  return CNAE_MAP[norm] ?? CNAE_MAP[norm.slice(0, 5)] ?? null;
}

// ─── Main ─────────────────────────────────────────────────────
async function main() {
  console.log(`\n🔍 Modo: ${APLICAR ? '✅ APLICAR' : '🔵 DRY-RUN (use --apply para salvar)'}\n`);

  // Busca todas as empresas com CNAE preenchido
  const { rows } = await pool.query<{
    id: string;
    razao_social: string;
    segmento: string;
    cnae_principal_codigo: string | null;
  }>(`
    SELECT id, COALESCE(nome_fantasia, razao_social) AS razao_social,
           segmento, cnae_principal_codigo
    FROM empresas
    WHERE deletado_em IS NULL
      AND cnae_principal_codigo IS NOT NULL
      AND cnae_principal_codigo <> ''
    ORDER BY segmento, cnae_principal_codigo
  `);

  console.log(`📊 Total de empresas com CNAE: ${rows.length}\n`);

  // Agrupa as correções por (segmento_atual → segmento_correto)
  const correcoes: { id: string; nome: string; atual: string; correto: string; cnae: string }[] = [];

  for (const emp of rows) {
    const correto = segmentoPorCnae(emp.cnae_principal_codigo);
    if (correto && correto !== emp.segmento) {
      correcoes.push({
        id:      emp.id,
        nome:    emp.razao_social,
        atual:   emp.segmento,
        correto,
        cnae:    emp.cnae_principal_codigo ?? '',
      });
    }
  }

  if (correcoes.length === 0) {
    console.log('✅ Nenhuma correção necessária — todos os segmentos já estão corretos.');
    await pool.end();
    return;
  }

  // Resumo por tipo de mudança
  const resumo: Record<string, number> = {};
  for (const c of correcoes) {
    const chave = `${c.atual} → ${c.correto}`;
    resumo[chave] = (resumo[chave] ?? 0) + 1;
  }

  console.log('📋 Correções a fazer:');
  for (const [tipo, qtd] of Object.entries(resumo)) {
    console.log(`   ${tipo.padEnd(30)} ${qtd} empresa(s)`);
  }
  console.log(`\n   TOTAL: ${correcoes.length} empresa(s)\n`);

  // Exemplos (até 10)
  console.log('📝 Exemplos (até 10):');
  for (const c of correcoes.slice(0, 10)) {
    console.log(`   CNAE ${c.cnae.padEnd(10)} | ${c.atual.padEnd(12)} → ${c.correto.padEnd(12)} | ${c.nome}`);
  }
  if (correcoes.length > 10) console.log(`   ... e mais ${correcoes.length - 10}`);

  if (!APLICAR) {
    console.log('\n💡 Para aplicar as correções, rode com --apply');
    await pool.end();
    return;
  }

  // Agrupa por segmento_correto para UPDATE em lote
  const porSegmento: Record<string, string[]> = {};
  for (const c of correcoes) {
    if (!porSegmento[c.correto]) porSegmento[c.correto] = [];
    porSegmento[c.correto].push(c.id);
  }

  let total = 0;
  for (const [seg, ids] of Object.entries(porSegmento)) {
    const { rowCount } = await pool.query(
      `UPDATE empresas
       SET segmento = $1, atualizado_em = NOW()
       WHERE id = ANY($2::uuid[])`,
      [seg, ids]
    );
    console.log(`\n✅ ${rowCount} empresa(s) corrigidas para '${seg}'`);
    total += rowCount ?? 0;
  }

  console.log(`\n🎉 ${total} empresa(s) corrigidas com sucesso!\n`);
  await pool.end();
}

main().catch(err => {
  console.error('❌ Erro:', err.message);
  process.exit(1);
});
