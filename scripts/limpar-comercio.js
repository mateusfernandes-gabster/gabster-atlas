// Remove empresas do segmento 'outro' vindas da Receita Federal
// (lojas e comércios de móveis/madeira — fora do foco Gabster por ora)
// Uso: node scripts/limpar-comercio.js

import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  console.log('\n================================================');
  console.log(' GABSTER ATLAS — Limpeza: Remover Comércio');
  console.log('================================================\n');

  const client = await pool.connect();
  try {
    // Contagem antes
    const { rows: [antes] } = await client.query(`
      SELECT
        COUNT(*) FILTER (WHERE segmento = 'marcenaria')  AS marcenarias,
        COUNT(*) FILTER (WHERE segmento = 'arquiteto')   AS arquitetos,
        COUNT(*) FILTER (WHERE segmento = 'industria')   AS industrias,
        COUNT(*) FILTER (WHERE segmento = 'outro')       AS comercio,
        COUNT(*)                                          AS total
      FROM empresas WHERE deletado_em IS NULL
    `);

    console.log('Situação atual:');
    console.log(`  Marcenarias: ${Number(antes.marcenarias).toLocaleString('pt-BR')}`);
    console.log(`  Arquitetos:  ${Number(antes.arquitetos).toLocaleString('pt-BR')}`);
    console.log(`  Indústrias:  ${Number(antes.industrias).toLocaleString('pt-BR')}`);
    console.log(`  Comércio:    ${Number(antes.comercio).toLocaleString('pt-BR')} ← serão removidos`);
    console.log(`  Total:       ${Number(antes.total).toLocaleString('pt-BR')}\n`);

    await client.query('BEGIN');

    // Remove eventos de timeline
    await client.query(`
      DELETE FROM timeline_eventos
      WHERE entidade_tipo = 'empresa'
        AND entidade_id IN (
          SELECT id FROM empresas
          WHERE segmento = 'outro'
            AND fonte_origem = 'receita_federal'
            AND deletado_em IS NULL
        )
    `);

    // Remove logs de fonte
    await client.query(`
      DELETE FROM data_sources_log
      WHERE entidade = 'empresas'
        AND entidade_id IN (
          SELECT id FROM empresas
          WHERE segmento = 'outro'
            AND fonte_origem = 'receita_federal'
            AND deletado_em IS NULL
        )
    `);

    // Remove as empresas
    const { rowCount } = await client.query(`
      DELETE FROM empresas
      WHERE segmento = 'outro'
        AND fonte_origem = 'receita_federal'
        AND deletado_em IS NULL
    `);

    await client.query('COMMIT');

    // Contagem depois
    const { rows: [depois] } = await client.query(`
      SELECT
        COUNT(*) FILTER (WHERE segmento = 'marcenaria')  AS marcenarias,
        COUNT(*) FILTER (WHERE segmento = 'arquiteto')   AS arquitetos,
        COUNT(*) FILTER (WHERE segmento = 'industria')   AS industrias,
        COUNT(*)                                          AS total
      FROM empresas WHERE deletado_em IS NULL
    `);

    console.log(`[OK] ${rowCount.toLocaleString('pt-BR')} empresas de comércio removidas.\n`);
    console.log('Situação final:');
    console.log(`  Marcenarias: ${Number(depois.marcenarias).toLocaleString('pt-BR')}`);
    console.log(`  Arquitetos:  ${Number(depois.arquitetos).toLocaleString('pt-BR')}`);
    console.log(`  Indústrias:  ${Number(depois.industrias).toLocaleString('pt-BR')}`);
    console.log(`  Total:       ${Number(depois.total).toLocaleString('pt-BR')}\n`);

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error('[ERRO]', err.message);
  process.exit(1);
});
