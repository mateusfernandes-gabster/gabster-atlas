/**
 * corrigir-mei.js
 *
 * Corrige empresas que estão com porte='MEI' mas NÃO têm opcao_mei=TRUE.
 *
 * Contexto:
 *   O script anterior (corrigir-porte.js) usava natureza_juridica IN ('2135','2143')
 *   como proxy para MEI. Isso é ERRADO: '2135' = Empresário Individual, que pode
 *   ser um EI normal (ME) e NÃO um MEI. O campo correto é opcao_mei=TRUE,
 *   que vem do arquivo Simples.zip da Receita Federal.
 *
 *   Se o Simples.zip ainda não foi processado (opcao_mei é NULL/FALSE por padrão),
 *   toda empresa com porte='MEI' por natureza_juridica será incorretamente MEI.
 *
 * O que este script faz:
 *   1. Corrige porte='MEI' → 'ME' em empresas sem opcao_mei=TRUE
 *   2. Adiciona a coluna opcao_mei ao banco se ainda não existir
 *   3. Exibe resumo antes e depois
 *
 * Uso:
 *   node scripts/corrigir-mei.js          # dry-run (mostra o impacto)
 *   node scripts/corrigir-mei.js --apply  # aplica as correções
 */

import 'dotenv/config';
import pg from 'pg';

const APLICAR = process.argv.includes('--apply');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// ── Garante que a coluna opcao_mei existe ──────────────────────────────────────
await pool.query(`
  ALTER TABLE empresas
  ADD COLUMN IF NOT EXISTS opcao_mei BOOLEAN DEFAULT FALSE
`);

// ── Diagnóstico: situação atual ────────────────────────────────────────────────
const { rows: antes } = await pool.query(`
  SELECT
    porte,
    natureza_juridica,
    opcao_mei,
    COUNT(*)::int AS qtd
  FROM empresas
  WHERE deletado_em IS NULL
    AND porte = 'MEI'
  GROUP BY porte, natureza_juridica, opcao_mei
  ORDER BY qtd DESC
`);

console.log('\n══════════════════════════════════════════════════════════');
console.log('  EMPRESAS COM PORTE = MEI (situação atual)');
console.log('══════════════════════════════════════════════════════════');
console.log(`  ${'natureza_juridica'.padEnd(22)} ${'opcao_mei'.padEnd(12)} ${'qtd'.padStart(8)}`);
console.log('  ' + '─'.repeat(46));
for (const r of antes) {
  const nat = (r.natureza_juridica || 'null').padEnd(22);
  const mei = String(r.opcao_mei ?? 'null').padEnd(12);
  console.log(`  ${nat} ${mei} ${String(r.qtd).padStart(8)}`);
}

// ── Identifica empresas a corrigir ────────────────────────────────────────────
const { rows: incorretas } = await pool.query(`
  SELECT id, COALESCE(nome_fantasia, razao_social) AS nome,
         natureza_juridica, porte, opcao_mei
  FROM empresas
  WHERE deletado_em IS NULL
    AND porte = 'MEI'
    AND (opcao_mei IS NULL OR opcao_mei = FALSE)
  ORDER BY nome
`);

console.log(`\n📋 Empresas com porte='MEI' mas sem opcao_mei=TRUE: ${incorretas.length}`);

if (incorretas.length === 0) {
  console.log('✅ Nenhuma correção necessária!\n');
  await pool.end();
  process.exit(0);
}

if (!APLICAR) {
  console.log('\n🔵 DRY-RUN: mostrando primeiras 20 empresas que seriam corrigidas (MEI → ME):');
  for (const e of incorretas.slice(0, 20)) {
    console.log(`   [${(e.natureza_juridica || '?').padEnd(6)}] ${e.nome}`);
  }
  if (incorretas.length > 20) console.log(`   ... e mais ${incorretas.length - 20}`);
  console.log('\n💡 Para aplicar, rode com --apply\n');
  await pool.end();
  process.exit(0);
}

// ── Aplica correções ───────────────────────────────────────────────────────────
console.log('\n✅ APLICAR — corrigindo...\n');

// 1. porte = 'MEI' sem opcao_mei → porte = 'ME'
const ids = incorretas.map(e => e.id);
const { rowCount: corrigidas } = await pool.query(`
  UPDATE empresas
  SET porte = 'ME',
      opcao_mei = FALSE,
      atualizado_em = NOW()
  WHERE id = ANY($1::uuid[])
`, [ids]);
console.log(`✅ ${corrigidas} empresas corrigidas: porte 'MEI' → 'ME'`);

// 2. Diagnóstico depois
const { rows: depois } = await pool.query(`
  SELECT porte, COUNT(*)::int AS qtd
  FROM empresas
  WHERE deletado_em IS NULL
  GROUP BY porte ORDER BY qtd DESC
`);

console.log('\n══════════════════════════════════════════════════════════');
console.log('  DISTRIBUIÇÃO DE PORTE — DEPOIS');
console.log('══════════════════════════════════════════════════════════');
for (const r of depois) {
  console.log(`  ${String(r.porte ?? 'null').padEnd(12)} ${String(r.qtd).padStart(10)}`);
}
console.log('══════════════════════════════════════════════════════════\n');

console.log('📌 Lembrete: para ter os dados exatos de MEI, importe o arquivo');
console.log('   Simples.zip da Receita Federal. O script import-receita-federal.js');
console.log('   já está preparado para processar esse arquivo automaticamente.\n');

await pool.end();
