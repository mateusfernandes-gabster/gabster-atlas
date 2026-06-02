// Roda com: node scripts/calcular-icp.js
// Calcula o score ICP de todas as empresas em um único UPDATE SQL.
// Critérios (pesos iguais = 1 cada, score de 0–10 por critério):
//
//  1. Porte        — MEI=2 | ME=5 | EPP=10 | MEDIO=7 | GRANDE=4
//  2. Instagram    — tem handle ativo: Sim=10 | Não=0
//  3. Arquitetos   — arq_evidencia=TRUE: Sim=10 | Não=0
//  4. Capital Soc. — <5k=0 | 5k-20k=2 | 20k-50k=4 | 50k-200k=7 | >200k=10
//  5. Tempo        — <1a=2 | 1-2a=4 | 2-5a=6 | 5-10a=8 | >10a=10
//
// Score final = média simples dos 5 critérios (0–10)
// Label: ≥8.5=Referência | ≥7=Evoluído | ≥5=Estruturado | ≥3=Operacional | <3=Pré-histórico

import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// ── 0. Garantir que as colunas existem ───────────────────────────────────────
console.log('🔧  Verificando colunas icp_score e icp_label...');
await pool.query(`
  ALTER TABLE empresas
    ADD COLUMN IF NOT EXISTS icp_score  NUMERIC(4, 2),
    ADD COLUMN IF NOT EXISTS icp_label  TEXT;
`);
console.log('    OK\n');

// ── 1. Calcular e gravar em batch (único UPDATE) ──────────────────────────────
console.log('⚙️  Calculando scores ICP...');
const t0 = Date.now();

const { rowCount } = await pool.query(`
  WITH calc AS (
    SELECT
      e.id,
      ROUND((
        COALESCE(CASE e.porte
          WHEN 'EPP'    THEN 10
          WHEN 'ME'     THEN 5
          WHEN 'MEI'    THEN 2
          WHEN 'GRANDE' THEN 4
          ELSE 0
        END, 0)
        +
        COALESCE((
          SELECT CASE WHEN pd.instagram_handle IS NOT NULL THEN 10 ELSE 0 END
          FROM presenca_digital pd WHERE pd.empresa_id = e.id
        ), 0)
        +
        COALESCE((
          SELECT CASE WHEN pd.arq_evidencia = TRUE THEN 10 ELSE 0 END
          FROM presenca_digital pd WHERE pd.empresa_id = e.id
        ), 0)
        +
        COALESCE(CASE
          WHEN e.capital_social > 200000 THEN 10
          WHEN e.capital_social > 50000  THEN 7
          WHEN e.capital_social > 20000  THEN 4
          WHEN e.capital_social > 5000   THEN 2
          ELSE 0
        END, 0)
        +
        COALESCE(CASE
          WHEN e.data_abertura < (NOW() - INTERVAL '10 years') THEN 10
          WHEN e.data_abertura < (NOW() - INTERVAL '5 years')  THEN 8
          WHEN e.data_abertura < (NOW() - INTERVAL '2 years')  THEN 6
          WHEN e.data_abertura < (NOW() - INTERVAL '1 year')   THEN 4
          WHEN e.data_abertura IS NOT NULL                      THEN 2
          ELSE 0
        END, 0)
      ) / 5.0, 2) AS score
    FROM empresas e
    WHERE e.deletado_em IS NULL
  )
  UPDATE empresas e
  SET
    icp_score     = c.score,
    icp_label     = CASE
      WHEN c.score >= 8.5 THEN 'Referência'
      WHEN c.score >= 7.0 THEN 'Evoluído'
      WHEN c.score >= 5.0 THEN 'Estruturado'
      WHEN c.score >= 3.0 THEN 'Operacional'
      ELSE 'Pré-histórico'
    END,
    atualizado_em = NOW()
  FROM calc c
  WHERE e.id = c.id
`);

const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`✅  ${rowCount.toLocaleString('pt-BR')} empresas atualizadas em ${elapsed}s\n`);

// ── 2. Resumo da distribuição ─────────────────────────────────────────────────
const dist = await pool.query(`
  SELECT
    icp_label                   AS label,
    COUNT(*)::int                AS total,
    ROUND(AVG(icp_score), 2)    AS score_medio,
    MIN(icp_score)              AS score_min,
    MAX(icp_score)              AS score_max
  FROM empresas
  WHERE deletado_em IS NULL AND icp_score IS NOT NULL
  GROUP BY icp_label
  ORDER BY score_medio DESC
`);

console.log('══════════════════════════════════════════════════════════════════');
console.log('  DISTRIBUIÇÃO ICP');
console.log('══════════════════════════════════════════════════════════════════');
console.log(`  ${'LABEL'.padEnd(16)} ${'TOTAL'.padStart(10)}  ${'MÉDIO'.padStart(6)}  ${'MÍN'.padStart(5)}  MÁX`);
console.log(`  ${'-'.repeat(55)}`);
for (const r of dist.rows) {
  console.log(
    `  ${String(r.label).padEnd(16)}` +
    ` ${String(r.total).padStart(10)}` +
    `  ${String(r.score_medio).padStart(6)}` +
    `  ${String(r.score_min).padStart(5)}` +
    `  ${r.score_max}`
  );
}

const totalCalc = dist.rows.reduce((a, r) => a + r.total, 0);
console.log(`  ${'-'.repeat(55)}`);
console.log(`  ${'TOTAL'.padEnd(16)} ${String(totalCalc).padStart(10)}`);
console.log('══════════════════════════════════════════════════════════════════\n');

await pool.end();
