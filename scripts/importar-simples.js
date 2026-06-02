/**
 * importar-simples.js
 *
 * Processa SOMENTE o arquivo Simples.zip da Receita Federal para:
 *   - Setar opcao_mei = TRUE  e porte = 'MEI' nas empresas que são MEI de verdade
 *   - Setar opcao_mei = FALSE e corrigir porte = 'ME' nas que estavam erradas
 *
 * Não reimporta Estabelecimentos nem Empresas — roda em minutos.
 *
 * Uso:
 *   node scripts/importar-simples.js "C:\Users\...\Documents\2026-03"
 *   node scripts/importar-simples.js "C:\Users\...\Documents\2026-03" --dry-run
 */

import 'dotenv/config';
import pg from 'pg';
import path from 'path';
import fs from 'fs';
import { createReadStream } from 'fs';
import readline from 'readline';

let unzipper;
try {
  unzipper = await import('unzipper');
} catch {
  console.error('\n[ERRO] Pacote "unzipper" não encontrado. Execute: npm install unzipper\n');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const BATCH = 1000;
const DRY_RUN = process.argv.includes('--dry-run');

// ─── Helper: processa um ZIP linha a linha ─────────────────────────────────────
async function processarZip(zipPath, onLinha) {
  const directory = await unzipper.Open.file(zipPath);
  for (const entry of directory.files) {
    if (entry.type !== 'File') continue;
    const stream = entry.stream();
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (line.trim()) await onLinha(line);
    }
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const rfDir = process.argv[2];

  console.log('\n════════════════════════════════════════════════════');
  console.log('  GABSTER ATLAS — Importar Simples.zip (opcao_mei)');
  console.log('════════════════════════════════════════════════════\n');

  if (!rfDir || !fs.existsSync(rfDir)) {
    console.error('[ERRO] Informe a pasta com o Simples.zip da RF.');
    console.error('       Uso: node scripts/importar-simples.js "C:\\...\\Documents\\2026-03"');
    process.exit(1);
  }

  const zipPath = path.join(rfDir, 'Simples.zip');
  if (!fs.existsSync(zipPath)) {
    console.error(`[ERRO] Arquivo não encontrado: ${zipPath}`);
    process.exit(1);
  }

  console.log(`[INFO] Arquivo: ${zipPath}`);
  console.log(`[INFO] Modo: ${DRY_RUN ? 'DRY-RUN (sem salvar)' : 'PRODUÇÃO'}\n`);

  // ── Garante coluna opcao_mei ───────────────────────────────────────────────
  await pool.query(`
    ALTER TABLE empresas
    ADD COLUMN IF NOT EXISTS opcao_mei BOOLEAN DEFAULT FALSE
  `);

  // ── Carrega mapa cnpj_basico → {id, porte} do banco ───────────────────────
  process.stdout.write('Carregando empresas do banco... ');
  const { rows } = await pool.query(`
    SELECT id,
           LEFT(REGEXP_REPLACE(cnpj, '[^0-9]', '', 'g'), 8) AS basico,
           porte,
           opcao_mei
    FROM empresas
    WHERE deletado_em IS NULL AND cnpj IS NOT NULL
  `);
  const empresaMap = new Map(rows.map(r => [r.basico, { id: r.id, porte: r.porte, opcao_mei: r.opcao_mei }]));
  console.log(`${empresaMap.size.toLocaleString('pt-BR')} empresas.\n`);

  // ── Processa Simples.zip ───────────────────────────────────────────────────
  // Layout (sem cabeçalho, separado por ';'):
  //   0=cnpj_basico  1=opcao_simples  2=data_opcao_simples  3=data_exclusao_simples
  //   4=opcao_mei    5=data_opcao_mei 6=data_exclusao_mei

  let loteMei    = [];   // ids a setar como MEI real
  let loteNaoMei = [];   // ids com opcao_mei=N (corrige se estiver errado)
  let totalLidos = 0, totalMei = 0, totalNaoMei = 0, totalIgnorados = 0;

  const flush = async () => {
    if (DRY_RUN) {
      totalMei    += loteMei.length;
      totalNaoMei += loteNaoMei.length;
      loteMei = []; loteNaoMei = [];
      return;
    }

    if (loteMei.length) {
      await pool.query(`
        UPDATE empresas
        SET opcao_mei = TRUE,
            porte = 'MEI',
            atualizado_em = NOW()
        WHERE id = ANY($1::uuid[])
      `, [loteMei]);
      totalMei += loteMei.length;
      loteMei = [];
    }

    if (loteNaoMei.length) {
      // Só corrige o porte se estava incorretamente como 'MEI'
      await pool.query(`
        UPDATE empresas
        SET opcao_mei = FALSE,
            porte = CASE WHEN porte = 'MEI' THEN 'ME' ELSE porte END,
            atualizado_em = NOW()
        WHERE id = ANY($1::uuid[])
      `, [loteNaoMei]);
      totalNaoMei += loteNaoMei.length;
      loteNaoMei = [];
    }
  };

  console.log('Processando Simples.zip...');
  const t0 = Date.now();

  await processarZip(zipPath, async linha => {
    totalLidos++;
    if (totalLidos % 500_000 === 0) {
      process.stdout.write(`\r  ${(totalLidos / 1_000_000).toFixed(1)}M linhas lidas...`);
    }

    const f = linha.split(';').map(s => (s || '').replace(/^"|"$/g, '').trim());
    if (!f[0]) return;

    const basico   = f[0].replace(/\D/g, '').slice(0, 8).padStart(8, '0');
    const opcaoMei = f[4]?.toUpperCase();  // 'S' ou 'N'
    const emp      = empresaMap.get(basico);

    if (!emp) { totalIgnorados++; return; }

    if (opcaoMei === 'S') {
      loteMei.push(emp.id);
    } else if (opcaoMei === 'N') {
      loteNaoMei.push(emp.id);
    }

    if (loteMei.length + loteNaoMei.length >= BATCH) await flush();
  });

  await flush();

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n\n[OK] Processamento concluído em ${elapsed}s\n`);

  // ── Resumo ─────────────────────────────────────────────────────────────────
  console.log('════════════════════════════════════════════════════');
  console.log(`  Linhas lidas no Simples.zip : ${totalLidos.toLocaleString('pt-BR')}`);
  console.log(`  Empresas fora do banco      : ${totalIgnorados.toLocaleString('pt-BR')} (ignoradas)`);
  console.log(`  MEI confirmados (opcao=S)   : ${totalMei.toLocaleString('pt-BR')}`);
  console.log(`  Não-MEI atualizados (op=N)  : ${totalNaoMei.toLocaleString('pt-BR')}`);
  if (DRY_RUN) {
    console.log('\n  ⚠️  DRY-RUN: nenhuma alteração foi salva.');
    console.log('  Rode sem --dry-run para aplicar.');
  }
  console.log('════════════════════════════════════════════════════\n');

  // ── Distribuição final de porte ────────────────────────────────────────────
  if (!DRY_RUN) {
    const { rows: dist } = await pool.query(`
      SELECT porte, COUNT(*)::int AS qtd
      FROM empresas WHERE deletado_em IS NULL
      GROUP BY porte ORDER BY qtd DESC
    `);
    console.log('Distribuição de porte após correção:');
    for (const r of dist) {
      console.log(`  ${String(r.porte ?? 'null').padEnd(10)} ${String(r.qtd).padStart(10)}`);
    }
    console.log();
  }

  await pool.end();
}

main().catch(err => {
  console.error('\n[ERRO FATAL]', err.message);
  pool.end().catch(() => {});
  process.exit(1);
});
