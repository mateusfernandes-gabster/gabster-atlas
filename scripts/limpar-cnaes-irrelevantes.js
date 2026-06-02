// Roda com: node scripts/limpar-cnaes-irrelevantes.js
// Adicione --confirmar para executar a exclusão. Sem a flag, apenas simula.
import 'dotenv/config';
import pg from 'pg';

const CNAES_EXCLUIR = [
  '4754701', // Comércio varejista de móveis
  '4744002', // Comércio varejista de ferragens e ferramentas
  '4615000', // Representantes comerciais e agentes do comércio
  '4671100', // Comércio atacadista de madeira e produtos derivados
  '4649404', // Comércio atacadista de móveis e artigos de colchoaria
];

const CONFIRMAR = process.argv.includes('--confirmar');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// ── 1. Preview ────────────────────────────────────────────────────────────────
const preview = await pool.query(`
  SELECT
    cnae_principal_codigo                AS cnae,
    cnae_principal_desc                  AS descricao,
    segmento,
    COUNT(*)::int                        AS total
  FROM empresas
  WHERE deletado_em IS NULL
    AND cnae_principal_codigo = ANY($1::text[])
  GROUP BY cnae_principal_codigo, cnae_principal_desc, segmento
  ORDER BY total DESC
`, [CNAES_EXCLUIR]);

const totalGeral = preview.rows.reduce((a, r) => a + r.total, 0);

console.log('\n══════════════════════════════════════════════════════════════════');
console.log('  EMPRESAS A EXCLUIR');
console.log('══════════════════════════════════════════════════════════════════');
console.log(`  ${'CNAE'.padEnd(12)} ${'SEGMENTO'.padEnd(14)} ${'TOTAL'.padStart(8)}  DESCRIÇÃO`);
console.log(`  ${'-'.repeat(65)}`);
for (const r of preview.rows) {
  console.log(
    `  ${String(r.cnae).padEnd(12)}` +
    ` ${String(r.segmento).padEnd(14)}` +
    ` ${String(r.total).padStart(8)}  ` +
    `${r.descricao ?? '—'}`
  );
}
console.log(`  ${'-'.repeat(65)}`);
console.log(`  ${'TOTAL GERAL'.padEnd(26)} ${String(totalGeral).padStart(8)}`);
console.log('══════════════════════════════════════════════════════════════════\n');

if (!CONFIRMAR) {
  console.log('⚠️  SIMULAÇÃO — nenhuma linha foi excluída.');
  console.log('   Para executar a exclusão, rode com a flag --confirmar:\n');
  console.log('   node scripts/limpar-cnaes-irrelevantes.js --confirmar\n');
  await pool.end();
  process.exit(0);
}

// ── 2. Exclusão real ──────────────────────────────────────────────────────────
console.log('🗑️  Executando exclusão...');

const result = await pool.query(`
  DELETE FROM empresas
  WHERE deletado_em IS NULL
    AND cnae_principal_codigo = ANY($1::text[])
    AND fonte_origem != 'hubspot_clientes'
`, [CNAES_EXCLUIR]);

console.log(`✅  ${result.rowCount.toLocaleString('pt-BR')} empresas excluídas com sucesso.`);
console.log('   (Empresas com fonte_origem = hubspot_clientes foram preservadas por segurança)\n');

await pool.end();
