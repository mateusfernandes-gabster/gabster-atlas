/**
 * Importa clientes-hubspot-icp.csv para o banco gabster_atlas
 * Uso: node scripts/import-hubspot-csv.js [caminho_do_csv]
 *
 * O CSV usa ponto-e-vírgula como separador e encoding UTF-8 com BOM.
 * Colunas: Razão Social;Nome Fantasia;CNPJ;Segmento;Município;UF;Bairro;CEP;
 *          Telefone;E-mail;CNAE Principal;Descrição CNAE;Situação Cadastral;Porte;
 *          Natureza Jurídica;Data Abertura;Capital Social (R$);Classificação Gabster;
 *          Score Geral;...;Instagram Handle;Seguidores IG;Freq. Posts IG;
 *          Possui Site;URL Site;Nível Site;Indício Arquitetos;...
 */

import 'dotenv/config';
import pg from 'pg';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const CSV_PATH = process.argv[2]
  || path.join(__dirname, '..', 'clientes-hubspot-icp.csv');

// ── Parser CSV com separador configurável ──────────────────────
function parseCSV(content, sep = ';') {
  // Remove BOM se presente
  const clean = content.replace(/^\uFEFF/, '');
  const lines = clean.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length < 2) return [];

  const headers = lines[0].split(sep).map(h => h.trim());
  const rows = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const values = [];
    let current = '';
    let inQuotes = false;
    for (const char of line) {
      if (char === '"') { inQuotes = !inQuotes; }
      else if (char === sep && !inQuotes) { values.push(current.trim()); current = ''; }
      else { current += char; }
    }
    values.push(current.trim());

    const row = {};
    headers.forEach((h, idx) => { row[h] = values[idx] ?? ''; });
    rows.push(row);
  }
  return rows;
}

// ── Normalização ───────────────────────────────────────────────
function normPorte(raw) {
  if (!raw) return null;
  const v = raw.toUpperCase().trim();
  if (v.includes('MEI'))  return 'MEI';
  if (v.includes('EPP'))  return 'EPP';
  if (v === 'ME' || v.includes('MICRO'))  return 'ME';
  if (v.includes('MÉDIO') || v.includes('MEDIO')) return 'MEDIO';
  if (v.includes('GRANDE')) return 'GRANDE';
  return null;
}

function normSegmento(raw) {
  if (!raw) return 'outro';
  const v = raw.toLowerCase().trim();
  if (v.includes('marcen')) return 'marcenaria';
  if (v.includes('arquit')) return 'arquiteto';
  if (v.includes('indust') || v.includes('indúst')) return 'industria';
  return 'outro';
}

function normHandle(raw) {
  if (!raw || raw.trim() === '' || raw.trim() === '-') return null;
  return raw.replace(/^@/, '').trim() || null;
}

function normInt(raw) {
  const n = parseInt(String(raw).replace(/\D/g, ''), 10);
  return isNaN(n) ? null : n;
}

function normBool(raw) {
  if (!raw) return false;
  return /sim|yes|true|1/i.test(raw.trim());
}

function normDate(raw) {
  if (!raw || raw.trim() === '') return null;
  // Aceita DD/MM/AAAA ou AAAA-MM-DD
  const parts = raw.trim().split(/[\/\-]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) return `${parts[0]}-${parts[1].padStart(2,'0')}-${parts[2].padStart(2,'0')}`;
    return `${parts[2]}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
  }
  return null;
}

function normCapital(raw) {
  if (!raw) return null;
  const n = parseFloat(String(raw).replace(/\./g, '').replace(',', '.'));
  return isNaN(n) ? null : n;
}

// ── Main ───────────────────────────────────────────────────────
async function main() {
  console.log('\n================================================');
  console.log(' GABSTER ATLAS - Importação HubSpot CSV');
  console.log('================================================\n');

  if (!fs.existsSync(CSV_PATH)) {
    console.error(`[ERRO] Arquivo não encontrado: ${CSV_PATH}`);
    console.error('       Uso: node scripts/import-hubspot-csv.js "caminho\\arquivo.csv"');
    process.exit(1);
  }

  const content = fs.readFileSync(CSV_PATH, 'utf8');
  const rows = parseCSV(content, ';');
  console.log(`[INFO] ${rows.length} registros encontrados.\n`);

  if (rows.length === 0) {
    console.error('[ERRO] Nenhum registro encontrado. Verifique o separador do CSV.');
    process.exit(1);
  }

  // Mostra as colunas detectadas para debug
  console.log('[INFO] Colunas detectadas:', Object.keys(rows[0]).join(' | '));
  console.log();

  const client = await pool.connect();
  let inseridos = 0, atualizados = 0, erros = 0;

  try {
    await client.query('BEGIN');

    for (const row of rows) {
      try {
        const razaoSocial  = row['Razão Social']?.trim()  || row['Razao Social']?.trim() || null;
        const nomeFantasia = row['Nome Fantasia']?.trim() || null;
        const cnpj         = row['CNPJ']?.trim() || null;
        const segmento     = normSegmento(row['Segmento']);
        const municipio    = row['Município']?.trim() || row['Municipio']?.trim() || null;
        const uf           = row['UF']?.trim().toUpperCase().slice(0, 2) || null;
        const bairro       = row['Bairro']?.trim() || null;
        const cep          = row['CEP']?.trim() || null;
        const telefone     = row['Telefone']?.trim() || null;
        const email        = row['E-mail']?.trim() || row['Email']?.trim() || null;
        const cnaeCod      = row['CNAE Principal']?.trim() || null;
        const cnaeDesc     = row['Descrição CNAE']?.trim() || row['Descricao CNAE']?.trim() || null;
        const situacao     = row['Situação Cadastral']?.trim() || row['Situacao Cadastral']?.trim() || 'ATIVA';
        const porte        = normPorte(row['Porte']);
        const natJuridica  = row['Natureza Jurídica']?.trim() || row['Natureza Juridica']?.trim() || null;
        const dataAbertura = normDate(row['Data Abertura']);
        const capital      = normCapital(row['Capital Social (R$)']);
        const prioridade   = normInt(row['Prioridade']) ?? 0;
        const handle       = normHandle(row['Instagram Handle']);
        const seguidores   = normInt(row['Seguidores IG']);
        const freqPosts    = row['Freq. Posts IG']?.trim() || null;
        const possuiSite   = normBool(row['Possui Site']);
        const urlSite      = row['URL Site']?.trim().startsWith('http') ? row['URL Site'].trim() : null;
        const nivelSite    = row['Nível Site']?.trim() || row['Nivel Site']?.trim() || null;
        const indicioArq   = normBool(row['Indício Arquitetos'] || row['Indicio Arquitetos']);

        if (!razaoSocial && !nomeFantasia) continue; // linha inválida

        // ── Upsert empresas ──────────────────────────────────────
        const upsertEmp = await client.query(`
          INSERT INTO empresas (
            cnpj, razao_social, nome_fantasia, segmento,
            municipio, uf, bairro, cep,
            telefone, email,
            cnae_principal_codigo, cnae_principal_desc,
            situacao_cadastral, porte, natureza_juridica,
            data_abertura, capital_social,
            prioridade, fonte_origem
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'hubspot-csv')
          ON CONFLICT (cnpj) DO UPDATE SET
            razao_social   = EXCLUDED.razao_social,
            nome_fantasia  = EXCLUDED.nome_fantasia,
            segmento       = EXCLUDED.segmento,
            municipio      = COALESCE(EXCLUDED.municipio, empresas.municipio),
            uf             = COALESCE(EXCLUDED.uf, empresas.uf),
            telefone       = COALESCE(EXCLUDED.telefone, empresas.telefone),
            email          = COALESCE(EXCLUDED.email, empresas.email),
            porte          = COALESCE(EXCLUDED.porte, empresas.porte),
            prioridade     = GREATEST(empresas.prioridade, EXCLUDED.prioridade),
            atualizado_em  = NOW()
          RETURNING id, (xmax = 0) AS was_inserted
        `, [cnpj || null, razaoSocial, nomeFantasia, segmento,
            municipio, uf || null, bairro, cep,
            telefone, email,
            cnaeCod, cnaeDesc,
            situacao, porte, natJuridica,
            dataAbertura, capital,
            prioridade]);

        const empresaId   = upsertEmp.rows[0].id;
        const wasInserted = upsertEmp.rows[0].was_inserted;
        if (wasInserted) inseridos++; else atualizados++;

        // ── Upsert presenca_digital (se tiver dados) ─────────────
        if (handle || seguidores || possuiSite || urlSite || indicioArq) {
          await client.query(`
            INSERT INTO presenca_digital (
              empresa_id, instagram_handle, ig_seguidores,
              ig_freq_posts, site_possui, site_url, site_nivel,
              arq_evidencia
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT (empresa_id) DO UPDATE SET
              instagram_handle = COALESCE(EXCLUDED.instagram_handle, presenca_digital.instagram_handle),
              ig_seguidores    = COALESCE(EXCLUDED.ig_seguidores,    presenca_digital.ig_seguidores),
              ig_freq_posts    = COALESCE(EXCLUDED.ig_freq_posts,    presenca_digital.ig_freq_posts),
              site_possui      = EXCLUDED.site_possui OR presenca_digital.site_possui,
              site_url         = COALESCE(EXCLUDED.site_url,         presenca_digital.site_url),
              site_nivel       = COALESCE(EXCLUDED.site_nivel,       presenca_digital.site_nivel),
              arq_evidencia    = EXCLUDED.arq_evidencia OR presenca_digital.arq_evidencia
          `, [empresaId, handle, seguidores, freqPosts, possuiSite, urlSite, nivelSite, indicioArq]);
        }

      } catch (rowErr) {
        console.warn(`[WARN] Linha ignorada: ${rowErr.message}`);
        erros++;
      }
    }

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
    await pool.end();
  }

  console.log('\n================================================');
  console.log(` ✅ Importação concluída!`);
  console.log(`    Inseridos:  ${inseridos}`);
  console.log(`    Atualizados: ${atualizados}`);
  console.log(`    Erros:      ${erros}`);
  console.log('================================================\n');
}

main().catch(e => { console.error('[FATAL]', e.message); process.exit(1); });
