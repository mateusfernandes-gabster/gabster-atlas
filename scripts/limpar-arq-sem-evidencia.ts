/**
 * Limpa arq_evidencia de empresas que estão marcadas como "trabalha com arquitetos"
 * mas não possuem nenhum arquiteto mapeado na tabela relacionamentos.
 *
 * Uso: node scripts/limpar-arq-sem-evidencia.bat (via .bat abaixo)
 */
import { config } from 'dotenv';
import { resolve } from 'path';
import { createRequire } from 'module';

// Carrega .env relativo ao cwd (pasta backend onde o bat executa)
config({ path: resolve(process.cwd(), '.env') });

const require = createRequire(import.meta.url);
const pg = require('pg');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

console.log('\n🧹 Limpando arq_evidencia sem relacionamentos mapeados...\n');

// 1. Diagnóstico: quantas empresas têm arq_evidencia=TRUE sem relacionamentos
const { rows: diagnostico } = await pool.query(`
  SELECT
    COUNT(*) FILTER (WHERE pd.arq_evidencia = TRUE)                          AS total_com_flag,
    COUNT(*) FILTER (WHERE pd.arq_evidencia = TRUE AND r.conta IS NULL)      AS sem_relacionamentos,
    COUNT(*) FILTER (WHERE pd.arq_evidencia = TRUE AND r.conta > 0)          AS com_relacionamentos
  FROM presenca_digital pd
  LEFT JOIN (
    SELECT empresa_id, COUNT(*) AS conta
    FROM relacionamentos
    WHERE ativo = TRUE
    GROUP BY empresa_id
  ) r ON r.empresa_id = pd.empresa_id
`);

const d = diagnostico[0];
console.log(`  📊 Com arq_evidencia=TRUE:      ${d.total_com_flag}`);
console.log(`  ✅ Com arquitetos mapeados:     ${d.com_relacionamentos}`);
console.log(`  ❌ Sem arquitetos (falso+):     ${d.sem_relacionamentos}\n`);

if (Number(d.sem_relacionamentos) === 0) {
  console.log('  Nenhuma correção necessária.\n');
  await pool.end();
  process.exit(0);
}

// 2. Limpa empresas com arq_evidencia=TRUE mas sem relacionamentos
const { rowCount } = await pool.query(`
  UPDATE presenca_digital SET
    arq_evidencia = FALSE,
    arq_handles   = NULL,
    arq_score     = 0,
    coletado_em   = NOW()
  WHERE arq_evidencia = TRUE
    AND empresa_id NOT IN (
      SELECT DISTINCT empresa_id
      FROM relacionamentos
      WHERE ativo = TRUE
    )
`);

console.log(`  ✅ ${rowCount} empresas corrigidas (arq_evidencia → FALSE)\n`);

// 3. Remove tags automáticas de arquiteto de empresas sem relacionamentos
const { rowCount: tagsRemovidas } = await pool.query(`
  DELETE FROM empresa_tags et
  USING tags t
  WHERE et.tag_id = t.id
    AND t.nome = 'Trabalha com arquitetos'
    AND et.empresa_id NOT IN (
      SELECT DISTINCT empresa_id
      FROM relacionamentos
      WHERE ativo = TRUE
    )
`);

console.log(`  🏷️  ${tagsRemovidas} tags "Trabalha com arquitetos" removidas\n`);

await pool.end();
console.log('✅ Limpeza concluída!\n');
