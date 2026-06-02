/**
 * Recalcula o score de todas as empresas ativas no banco.
 * Uso: npx tsx scripts/recalcular-scores.ts
 */

// 1. Carrega dotenv ANTES de qualquer import que use process.env
import { config } from 'dotenv';
import { resolve } from 'path';
import { createRequire } from 'module';

config({ path: resolve(process.cwd(), '.env') });

// 2. Agora importa dinamicamente (depois que o env está carregado)
const { calcularScore } = await import('../src/services/score.service.js');

const require = createRequire(import.meta.url);
const pg = require('pg');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// 3. Busca todas as empresas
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
  const { id, nome } = rows[i] as { id: string; nome: string };
  try {
    await calcularScore(id);
    ok++;
    if ((i + 1) % 100 === 0 || i === rows.length - 1) {
      const pct = Math.round(((i + 1) / rows.length) * 100);
      const elapsed = ((Date.now() - inicio) / 1000).toFixed(0);
      console.log(`  [${pct}%] ${i + 1}/${rows.length} — ${elapsed}s — última: ${nome}`);
    }
  } catch (e) {
    erro++;
    console.warn(`  ⚠️  Erro em ${nome}: ${(e as Error).message}`);
  }
}

await pool.end();

const total = ((Date.now() - inicio) / 1000).toFixed(1);
console.log(`\n✅ Concluído em ${total}s — ${ok} recalculados, ${erro} erros.\n`);
