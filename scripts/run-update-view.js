// Executa o update-view-empresa-completa.sql usando a DATABASE_URL do .env
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { config } from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: join(__dirname, '../.env') });

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const sql = readFileSync(join(__dirname, 'update-view-empresa-completa.sql'), 'utf8');

try {
  await pool.query(sql);
  console.log('✅ VIEW empresa_completa atualizada com sucesso!');
} catch (err) {
  console.error('❌ Erro ao atualizar a VIEW:', err.message);
} finally {
  await pool.end();
}
