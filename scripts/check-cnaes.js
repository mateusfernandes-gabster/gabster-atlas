// Roda com: node scripts/check-cnaes.js
import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const { rows } = await pool.query(`
  SELECT
    cnae_principal_codigo                        AS cnae,
    cnae_principal_desc                          AS descricao,
    segmento,
    COUNT(*)::int                                AS total,
    ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (PARTITION BY segmento), 2) AS pct_segmento
  FROM empresas
  WHERE deletado_em IS NULL
    AND cnae_principal_codigo IS NOT NULL
  GROUP BY cnae_principal_codigo, cnae_principal_desc, segmento
  ORDER BY segmento, total DESC
`);

// Agrupar por segmento
const porSegmento = {};
for (const r of rows) {
  if (!porSegmento[r.segmento]) porSegmento[r.segmento] = [];
  porSegmento[r.segmento].push(r);
}

for (const [seg, lista] of Object.entries(porSegmento)) {
  const totalSeg = lista.reduce((a, b) => a + b.total, 0);
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`  SEGMENTO: ${seg.toUpperCase()}  —  ${totalSeg.toLocaleString('pt-BR')} empresas`);
  console.log(`${'═'.repeat(70)}`);
  console.log(`  ${'CNAE'.padEnd(10)} ${'TOTAL'.padStart(8)}  ${'%'.padStart(6)}  DESCRIÇÃO`);
  console.log(`  ${'-'.repeat(66)}`);
  for (const r of lista.slice(0, 30)) {
    console.log(
      `  ${String(r.cnae).padEnd(10)}` +
      ` ${String(r.total).padStart(8)}` +
      `  ${String(r.pct_segmento).padStart(5)}%  ` +
      `${r.descricao ?? '—'}`
    );
  }
  if (lista.length > 30) {
    console.log(`  ... e mais ${lista.length - 30} CNAEs`);
  }
}

await pool.end();
