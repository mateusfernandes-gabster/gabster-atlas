/**
 * Recalcula o score de todas as empresas ativas no banco.
 * Uso: node scripts/recalcular-scores.js
 */
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { config } from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, '../.env') });

// Importa via ts-node/esm ou após build — usa o JS compilado se existir
const { calcularScore } = await import('../dist/services/score.service.js').catch(() =>
  import('../src/services/score.service.ts')
);

const { default: pg } = await import('pg');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const { rows } = await pool.query(
  `SELECT id, COALESCE(nome_fantasia, razao_social) AS nome
   FROM empresas
   WHERE deletado_em IS NULL
   ORDER BY criado_em ASC`
);

console.log(`\n🔄 Recalculando scores de ${rows.length} empresas...\n`);

let ok = 0, erro = 0;
const inicio = Date.now();

for (let i = 0; i < rows.length; i++) {
  const { id, nome } = rows[i];
  try {
    await calcularScore(id);
    ok++;
    if ((i + 1) % 50 === 0 || i === rows.length - 1) {
      const pct = Math.round(((i + 1) / rows.length) * 100);
      const elapsed = ((Date.now() - inicio) / 1000).toFixed(0);
      console.log(`  [${pct}%] ${i + 1}/${rows.length} — ${elapsed}s — última: ${nome}`);
    }
  } catch (e) {
    erro++;
    console.warn(`  ⚠️  Erro em ${nome}: ${e.message}`);
  }
}

await pool.end();

const total = ((Date.now() - inicio) / 1000).toFixed(1);
console.log(`\n✅ Concluído em ${total}s — ${ok} recalculados, ${erro} erros.\n`);
