// Roda com: node scripts/corrigir-porte.js
//
// Problema: o script de importação mapeou os códigos RF errado:
//   código '01' → gravou 'MEI'  (correto = 'ME' — Micro Empresa)
//   código '02' → gravou 'ME'   (não existe na RF, zero registros)
//   código '05' → gravou 'MEDIO' (correto = 'GRANDE' — RF chama de "Demais")
//   MEI real = detectado via natureza_juridica IN ('2135','2143')
//
// Esta migração corrige os dados sem reimportar tudo.
import 'dotenv/config';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// ── Preview antes ─────────────────────────────────────────────────────────────
const antes = await pool.query(`
  SELECT porte, COUNT(*)::int as total
  FROM empresas WHERE deletado_em IS NULL
  GROUP BY porte ORDER BY total DESC
`);

console.log('\n══════════════════════════════════════════════');
console.log('  DISTRIBUIÇÃO DE PORTE — ANTES');
console.log('══════════════════════════════════════════════');
for (const r of antes.rows) {
  console.log(`  ${String(r.porte ?? 'null').padEnd(12)} ${String(r.total).padStart(10)}`);
}

// ── Correções ─────────────────────────────────────────────────────────────────
console.log('\n🔧  Aplicando correções...\n');

// 1. Empresas com porte='MEI' que NÃO são MEI pela natureza jurídica
//    → são Micro Empresas reais, devem ser 'ME'
const r1 = await pool.query(`
  UPDATE empresas
  SET porte = 'ME', atualizado_em = NOW()
  WHERE porte = 'MEI'
    AND (natureza_juridica IS NULL OR natureza_juridica NOT IN ('2135', '2143'))
    AND deletado_em IS NULL
`);
console.log(`✅  ${r1.rowCount.toLocaleString('pt-BR')} empresas: 'MEI' (código RF 01) → 'ME' (Micro Empresa)`);

// 2. ⚠️  REMOVIDO: lógica de natureza_juridica='2135' como proxy de MEI
//    natureza_juridica '2135' = Empresário Individual — NÃO é necessariamente MEI.
//    MEI real = somente quando opcao_mei=TRUE (do arquivo Simples.zip da RF).
//    Use o script corrigir-mei.js para corrigir porte='MEI' sem opcao_mei.
const r2 = { rowCount: 0 };
console.log(`⏭️   Passo 2 ignorado: natureza_juridica não é indicador confiável de MEI.`);

// 3. Código '05' da RF = "Demais" (GRANDE porte) → corrigir de 'MEDIO' para 'GRANDE'
//    Nota: se preferir manter 'MEDIO' para marcenarias de médio porte, comente este bloco.
const r3 = await pool.query(`
  UPDATE empresas
  SET porte = 'GRANDE', atualizado_em = NOW()
  WHERE porte = 'MEDIO'
    AND deletado_em IS NULL
`);
console.log(`✅  ${r3.rowCount.toLocaleString('pt-BR')} empresas: 'MEDIO' (código RF 05 = "Demais") → 'GRANDE'`);

// ── Preview depois ────────────────────────────────────────────────────────────
const depois = await pool.query(`
  SELECT porte, COUNT(*)::int as total
  FROM empresas WHERE deletado_em IS NULL
  GROUP BY porte ORDER BY total DESC
`);

console.log('\n══════════════════════════════════════════════');
console.log('  DISTRIBUIÇÃO DE PORTE — DEPOIS');
console.log('══════════════════════════════════════════════');
for (const r of depois.rows) {
  console.log(`  ${String(r.porte ?? 'null').padEnd(12)} ${String(r.total).padStart(10)}`);
}
console.log('══════════════════════════════════════════════\n');

// ── Recalcular ICP após correção (via CTE para evitar expressões duplicadas) ──
console.log('⚙️  Recalculando scores ICP com os portes corrigidos...');
const t0 = Date.now();

const icp = await pool.query(`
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
    icp_score = c.score,
    icp_label = CASE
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
console.log(`✅  ICP recalculado: ${icp.rowCount.toLocaleString('pt-BR')} empresas em ${((Date.now()-t0)/1000).toFixed(1)}s\n`);

await pool.end();
