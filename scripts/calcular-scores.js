/**
 * GABSTER ATLAS — Cálculo de Scores em Lote
 *
 * Calcula o score de todas as empresas ainda sem score ativo,
 * ou de todas (com --force).
 *
 * Uso:
 *   node scripts/calcular-scores.js           (apenas sem score)
 *   node scripts/calcular-scores.js --force   (recalcula todas)
 *   node scripts/calcular-scores.js --uf SP   (filtra por estado)
 *   node scripts/calcular-scores.js --seg marcenaria
 */

import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const FORCE  = process.argv.includes('--force');
const UF_ARG = process.argv.find((_, i, a) => a[i-1] === '--uf');
const SEG    = process.argv.find((_, i, a) => a[i-1] === '--seg');
const BATCH  = 200;

// ─── Pesos de score ───────────────────────────────────────────
const PESOS = { estrutura: 0.20, digital: 0.25, relacionamento: 0.30, potencial: 0.25 };

// ─── Sub-scores ───────────────────────────────────────────────
function scoreEstrutura(emp) {
  let s = 0;
  // Tempo de mercado (peso 40%)
  if (emp.criado_em) {
    const anos = (Date.now() - new Date(emp.criado_em).getTime()) / (365.25*24*3600*1000);
    s += (anos > 20 ? 10 : anos > 10 ? 9 : anos > 5 ? 7 : anos > 2 ? 5 : 2) * 0.40;
  }
  // Segmento (peso 30%) — marcenaria > industria > arquiteto
  const segMap = { marcenaria: 10, industria: 8, arquiteto: 7, outro: 4 };
  s += (segMap[emp.segmento] ?? 4) * 0.30;
  // Tem CNPJ com dados (peso 30%)
  s += (emp.cnpj ? 8 : 3) * 0.30;
  return Math.min(10, Math.max(0, s));
}

function scoreDigital(pd) {
  if (!pd) return 0;
  let s = 0;
  const seg = Number(pd.ig_seguidores) || 0;
  // Seguidores Instagram (35%)
  s += (seg > 30000 ? 10 : seg > 10000 ? 8 : seg > 2000 ? 6 : seg > 500 ? 4 : seg > 0 ? 1 : 0) * 0.35;
  // Frequência posts (25%)
  const fMap = { '4x/semana': 10, '3x/semana': 8, '2x/semana': 7, '1x/semana': 5, 'esporádico': 2, 'Diária': 10, 'Semanal': 8 };
  s += (fMap[pd.ig_freq_posts] ?? 0) * 0.25;
  // Site (25%)
  const sMap = { Premium: 10, Profissional: 7, Amador: 4 };
  s += (pd.site_possui ? (sMap[pd.site_nivel] ?? 2) : 0) * 0.25;
  // Google nota (15%)
  const nota = Number(pd.google_nota) || 0;
  s += (nota >= 4.8 ? 10 : nota >= 4.5 ? 8 : nota >= 4.0 ? 6 : nota >= 3.5 ? 4 : nota > 0 ? 2 : 0) * 0.15;
  return Math.min(10, Math.max(0, s));
}

function scoreRelacionamento(pd) {
  if (!pd) return 0;
  let s = 0;
  s += (pd.arq_evidencia ? Math.min(10, Number(pd.arq_score) || 5) : 0) * 0.60;
  s += (Number(pd.ig_seguidores) > 5000 ? 6 : Number(pd.ig_seguidores) > 1000 ? 4 : 2) * 0.40;
  return Math.min(10, Math.max(0, s));
}

function scorePotencial(se, sd, sr) {
  let s = 1; // base
  if (se >= 6) s += 2;
  if (sd >= 5) s += 2.5;
  if (sr >= 6) s += 3.5;
  if (se >= 8 && sd >= 7) s += 1; // bônus combinação
  return Math.min(10, Math.max(0, s));
}

function classificacao(geral) {
  if (geral >= 8.5) return 'Referência';
  if (geral >= 7.0) return 'Evoluído';
  if (geral >= 5.0) return 'Estruturado';
  if (geral >= 3.0) return 'Operacional';
  return 'Pré-histórico';
}

// ─── Main ─────────────────────────────────────────────────────
async function main() {
  console.log('\n================================================');
  console.log(' GABSTER ATLAS — Cálculo de Scores');
  console.log('================================================\n');

  const client = await pool.connect();

  // Busca configuração de pesos do banco (se houver)
  const { rows: configs } = await client.query(
    `SELECT pesos FROM score_config WHERE ativo = true LIMIT 1`
  );
  const pesos = configs[0]?.pesos || PESOS;
  console.log('[INFO] Pesos:', JSON.stringify(pesos));

  // Monta query de empresas a processar
  let whereExtra = '';
  const params = [];
  if (!FORCE) {
    whereExtra += ` AND e.id NOT IN (SELECT empresa_id FROM scores WHERE ativo = true)`;
  }
  if (UF_ARG) { params.push(UF_ARG); whereExtra += ` AND e.uf = $${params.length}`; }
  if (SEG)    { params.push(SEG);    whereExtra += ` AND e.segmento = $${params.length}`; }

  const { rows: [cnt] } = await client.query(
    `SELECT COUNT(*) as n FROM empresas e WHERE e.deletado_em IS NULL ${whereExtra}`, params
  );
  const total = Number(cnt.n);
  console.log(`[INFO] Empresas para calcular: ${total.toLocaleString('pt-BR')}`);
  if (FORCE) console.log('[INFO] Modo --force: recalculando todas.');
  console.log();

  if (total === 0) {
    console.log('[OK] Nenhuma empresa sem score. Use --force para recalcular todas.\n');
    client.release();
    await pool.end();
    return;
  }

  let processadas = 0, erros = 0;
  let offset = 0;

  while (offset < total) {
    const { rows: lote } = await client.query(`
      SELECT e.*,
        pd.ig_seguidores, pd.ig_freq_posts, pd.ig_tipo_conteudo,
        pd.site_possui, pd.site_nivel,
        pd.arq_evidencia, pd.arq_score,
        gd.nota AS google_nota
      FROM empresas e
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      LEFT JOIN google_data      gd ON gd.empresa_id = e.id
      WHERE e.deletado_em IS NULL ${whereExtra}
      ORDER BY e.prioridade DESC, e.id
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `, [...params, BATCH, offset]);

    if (!lote.length) break;

    await client.query('BEGIN');
    for (const emp of lote) {
      try {
        const se = scoreEstrutura(emp);
        const sd = scoreDigital(emp);
        const sr = scoreRelacionamento(emp);
        const sp = scorePotencial(se, sd, sr);

        const geral = (
          pesos.estrutura * se +
          (pesos.digital ?? 0.25) * sd +
          pesos.relacionamento * sr +
          (pesos.potencial_gabster ?? pesos.potencial ?? 0.25) * sp
        );

        const clas = classificacao(geral);

        // Desativa score anterior
        await client.query(
          `UPDATE scores SET ativo = false WHERE empresa_id = $1 AND ativo = true`,
          [emp.id]
        );

        // Insere novo score
        await client.query(`
          INSERT INTO scores (
            empresa_id, versao_algoritmo, ativo,
            score_geral, score_estrutura, score_digital,
            score_relacionamento, score_potencial_gabster,
            classificacao, pesos_utilizados
          ) VALUES ($1,'v1',true,$2,$3,$4,$5,$6,$7,$8)
        `, [
          emp.id,
          geral.toFixed(2),
          se.toFixed(2),
          sd.toFixed(2),
          sr.toFixed(2),
          sp.toFixed(2),
          clas,
          JSON.stringify(pesos),
        ]);

        // Atualiza classificação na empresa (para queries rápidas)
        await client.query(
          `UPDATE empresas SET classificacao = $1, atualizado_em = NOW() WHERE id = $2`,
          [clas, emp.id]
        );

        processadas++;
      } catch (err) {
        erros++;
        if (erros <= 5) console.error(`  [AVISO] Empresa ${emp.id}: ${err.message}`);
      }
    }
    await client.query('COMMIT');

    offset += lote.length;
    const pct = Math.min(100, Math.round(offset / total * 100));
    process.stdout.write(`\r  ${pct}% — ${offset.toLocaleString('pt-BR')} / ${total.toLocaleString('pt-BR')}  `);
  }

  console.log('\n');

  // Distribuição final
  const { rows: dist } = await client.query(`
    SELECT classificacao, COUNT(*) as n
    FROM scores WHERE ativo = true
    GROUP BY classificacao
    ORDER BY CASE classificacao
      WHEN 'Referência'   THEN 1
      WHEN 'Evoluído'     THEN 2
      WHEN 'Estruturado'  THEN 3
      WHEN 'Operacional'  THEN 4
      ELSE 5
    END
  `);

  console.log('[OK] Scores calculados!');
  console.log(`     Processadas: ${processadas.toLocaleString('pt-BR')}`);
  console.log(`     Erros:       ${erros}\n`);
  console.log('Distribuição:');
  for (const r of dist) {
    console.log(`  ${r.classificacao.padEnd(14)} ${Number(r.n).toLocaleString('pt-BR')}`);
  }
  console.log();

  client.release();
  await pool.end();
}

main().catch(err => {
  console.error('\n[ERRO FATAL]', err.message);
  pool.end().catch(() => {});
  process.exit(1);
});
