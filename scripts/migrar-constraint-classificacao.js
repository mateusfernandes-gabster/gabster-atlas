/**
 * GABSTER ATLAS — Migração: Fix constraint scores_classificacao_check
 *
 * Problema: O constraint no banco foi criado com valores acentuados
 * (Referência, Evoluído, Pré-histórico), mas o código agora insere
 * valores ASCII (Referencia, Evoluido, Pre-historico).
 *
 * Esta migração:
 *  1. Mostra a definição atual do constraint
 *  2. Corrige linhas existentes na tabela scores com valores acentuados
 *  3. Recria o constraint com valores ASCII
 *
 * Uso: node scripts/migrar-constraint-classificacao.js
 */

import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  const client = await pool.connect();
  try {
    console.log('🔍 Verificando constraint atual...\n');

    // 1. Mostrar definição atual do constraint
    const constraintRes = await client.query(`
      SELECT pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conname = 'scores_classificacao_check'
    `);

    if (constraintRes.rows.length === 0) {
      console.log('⚠️  Constraint scores_classificacao_check não encontrado no banco.');
      console.log('   Pode já ter sido removido ou nunca existiu.\n');
    } else {
      console.log('📋 Constraint atual:');
      console.log('   ', constraintRes.rows[0].def);
      console.log();
    }

    // 2. Verificar valores distintos existentes na tabela scores
    const valoresRes = await client.query(`
      SELECT classificacao, COUNT(*) as qtd
      FROM scores
      GROUP BY classificacao
      ORDER BY qtd DESC
    `);

    if (valoresRes.rows.length > 0) {
      console.log('📊 Valores atuais na tabela scores:');
      for (const row of valoresRes.rows) {
        console.log(`   "${row.classificacao}": ${row.qtd} registros`);
      }
      console.log();
    } else {
      console.log('📊 Tabela scores está vazia.\n');
    }

    // 3. Iniciar transação para fazer as mudanças
    await client.query('BEGIN');

    try {
      // 3a. Remover constraint existente
      console.log('🔧 Removendo constraint antigo...');
      await client.query(`
        ALTER TABLE scores DROP CONSTRAINT IF EXISTS scores_classificacao_check
      `);
      console.log('   ✓ Constraint removido\n');

      // 3b. Corrigir valores acentuados existentes
      console.log('🔧 Corrigindo valores acentuados existentes...');
      const updates = [
        ['Referência',    'Referencia'],
        ['Evoluído',      'Evoluido'],
        ['Pré-histórico', 'Pre-historico'],
        // Variações alternativas que possam existir
        ['Referencia',    'Referencia'],   // já correto
        ['Evoluido',      'Evoluido'],     // já correto
        ['Pre-historico', 'Pre-historico'], // já correto
        ['Estruturado',   'Estruturado'],  // já correto
        ['Operacional',   'Operacional'],  // já correto
      ];

      let totalCorrigidos = 0;
      for (const [velho, novo] of updates) {
        if (velho === novo) continue;
        const res = await client.query(
          `UPDATE scores SET classificacao = $1 WHERE classificacao = $2`,
          [novo, velho]
        );
        if (res.rowCount > 0) {
          console.log(`   ✓ "${velho}" → "${novo}": ${res.rowCount} registros`);
          totalCorrigidos += res.rowCount;
        }
      }

      // Corrigir qualquer valor desconhecido (fallback para Operacional)
      const desconhecidosRes = await client.query(`
        UPDATE scores
        SET classificacao = 'Operacional'
        WHERE classificacao NOT IN ('Referencia','Evoluido','Estruturado','Operacional','Pre-historico')
        RETURNING classificacao
      `);
      if (desconhecidosRes.rowCount > 0) {
        console.log(`   ⚠️  ${desconhecidosRes.rowCount} registros com valor desconhecido → "Operacional"`);
        totalCorrigidos += desconhecidosRes.rowCount;
      }

      if (totalCorrigidos === 0) {
        console.log('   Nenhum registro precisou ser corrigido.');
      }
      console.log();

      // 3c. Recriar constraint com valores ASCII
      console.log('🔧 Recriando constraint com valores ASCII...');
      await client.query(`
        ALTER TABLE scores
        ADD CONSTRAINT scores_classificacao_check
        CHECK (classificacao IN ('Referencia','Evoluido','Estruturado','Operacional','Pre-historico'))
      `);
      console.log('   ✓ Constraint recriado\n');

      // 4. Verificar novo constraint
      const novoConstraintRes = await client.query(`
        SELECT pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE conname = 'scores_classificacao_check'
      `);
      console.log('✅ Novo constraint:');
      console.log('   ', novoConstraintRes.rows[0]?.def);
      console.log();

      await client.query('COMMIT');
      console.log('✅ Migração concluída com sucesso!');
      console.log();
      console.log('🚀 Agora rode o recálculo de scores:');
      console.log('   npx tsx scripts/recalcular-scores.ts --novos --lote 30');

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }

  } catch (err) {
    console.error('❌ Erro durante a migração:', err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
