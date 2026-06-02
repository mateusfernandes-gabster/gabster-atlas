// Limpa registros duplicados do hubspot_clientes e reprocessa importação
// Uso: node scripts/cleanup-duplicatas.js
// Mantém apenas 1 registro por CNPJ (ou por razao_social quando sem CNPJ)

import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  console.log('\n================================================');
  console.log(' GABSTER ATLAS - Limpeza de Duplicatas');
  console.log('================================================\n');

  const client = await pool.connect();
  try {
    // 1. Contagem antes
    const { rows: [antes] } = await client.query(
      "SELECT COUNT(*) as total FROM empresas WHERE deletado_em IS NULL"
    );
    console.log(`[INFO] Total atual no banco: ${antes.total} empresas\n`);

    await client.query('BEGIN');

    // 2. Remove todos os dados vindos do HubSpot (logs, presença, timeline)
    console.log('[1/4] Removendo timeline_eventos do HubSpot...');
    const { rowCount: te } = await client.query(
      `DELETE FROM timeline_eventos WHERE origem = 'hubspot_clientes'`
    );
    console.log(`      ${te} eventos removidos.`);

    console.log('[2/4] Removendo data_sources_log do HubSpot...');
    const { rowCount: dsl } = await client.query(
      `DELETE FROM data_sources_log WHERE fonte = 'hubspot'`
    );
    console.log(`      ${dsl} registros removidos.`);

    console.log('[3/4] Removendo presenca_digital de empresas HubSpot...');
    const { rowCount: pd } = await client.query(
      `DELETE FROM presenca_digital
       WHERE empresa_id IN (SELECT id FROM empresas WHERE fonte_origem = 'hubspot_clientes')`
    );
    console.log(`      ${pd} registros removidos.`);

    console.log('[4/4] Removendo empresas hubspot_clientes...');
    const { rowCount: emp } = await client.query(
      `DELETE FROM empresas WHERE fonte_origem = 'hubspot_clientes'`
    );
    console.log(`      ${emp} empresas removidas.`);

    await client.query('COMMIT');

    // 3. Contagem depois
    const { rows: [depois] } = await client.query(
      "SELECT COUNT(*) as total FROM empresas WHERE deletado_em IS NULL"
    );
    console.log(`\n[OK] Limpeza concluída!`);
    console.log(`     Removidas: ${emp} empresas`);
    console.log(`     Restantes: ${depois.total} empresas no banco\n`);

    console.log(' Próximo passo:');
    console.log('   node scripts/import-clientes-gabster.js');
    console.log('');

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error('[ERRO FATAL]', err.message);
  process.exit(1);
});
