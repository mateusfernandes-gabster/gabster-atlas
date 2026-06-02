// Importa clientes_gabster_para_enricher.csv para o banco gabster_atlas
// Uso: node scripts/import-clientes-gabster.js [caminho_do_csv]
// Sem dependencias externas — usa apenas Node.js nativo

import 'dotenv/config';
import pg from 'pg';
import fs from 'fs';
import path from 'path';

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const CSV_PATH = process.argv[2] || path.join(
  process.cwd(), '..', '..', 'clientes_gabster_para_enricher.csv'
);

// Parser CSV simples (sem dependencias)
function parseCSV(content) {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length < 2) return [];

  const headers = lines[0].split(',').map(h => h.trim());
  const rows = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    // Separar por virgula respeitando aspas
    const values = [];
    let current = '';
    let inQuotes = false;
    for (const char of line) {
      if (char === '"') { inQuotes = !inQuotes; }
      else if (char === ',' && !inQuotes) { values.push(current.trim()); current = ''; }
      else { current += char; }
    }
    values.push(current.trim());

    const row = {};
    headers.forEach((h, idx) => { row[h] = values[idx] || ''; });
    rows.push(row);
  }
  return rows;
}

async function main() {
  console.log('\n================================================');
  console.log(' GABSTER ATLAS - Importacao de Clientes');
  console.log('================================================\n');

  if (!fs.existsSync(CSV_PATH)) {
    console.error(`[ERRO] Arquivo nao encontrado: ${CSV_PATH}`);
    console.error('       Uso: node scripts/import-clientes-gabster.js "C:\\caminho\\arquivo.csv"');
    process.exit(1);
  }

  const content = fs.readFileSync(CSV_PATH, 'utf8');
  const rows = parseCSV(content);
  console.log(`[INFO] ${rows.length} registros encontrados no CSV.`);
  console.log('[INFO] Importando...\n');

  const client = await pool.connect();
  let inseridos = 0;
  let atualizados = 0;
  let erros = 0;

  try {
    for (const row of rows) {
      try {
        const handle   = row.instagram?.startsWith('@') ? row.instagram.replace('@', '').trim() : null;
        const cnpj     = row.cnpj?.match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/) ? row.cnpj.trim() : null;
        const site     = row.site?.startsWith('http') ? row.site.trim() : null;
        const telefone = row.telefone?.trim() || null;
        const uf_raw   = row.uf?.trim() || null;
        const uf       = (uf_raw && uf_raw.length === 2) ? uf_raw.toUpperCase() : null;
        const municipio = (uf !== null) ? (row.municipio?.trim() || null) : null;
        const nome     = row.razao_social?.trim() || null;

        // Deduplicação: CNPJ tem prioridade; sem CNPJ usa razao_social
        let empresa;
        if (cnpj) {
          const { rows: [r] } = await client.query(`
            INSERT INTO empresas (
              cnpj, razao_social, nome_fantasia,
              municipio, uf, telefone, site_url,
              segmento, fonte_origem, status_enriquecimento, prioridade
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
            ON CONFLICT (cnpj) DO UPDATE SET
              municipio     = COALESCE(EXCLUDED.municipio, empresas.municipio),
              telefone      = COALESCE(EXCLUDED.telefone,  empresas.telefone),
              site_url      = COALESCE(EXCLUDED.site_url,  empresas.site_url),
              atualizado_em = NOW()
            RETURNING id, (xmax = 0) AS inserido
          `, [cnpj, nome, nome, municipio, uf, telefone, site,
              'marcenaria', 'hubspot_clientes', 'pendente', 10]);
          empresa = r;
        } else {
          // Sem CNPJ: busca por razao_social exata antes de inserir
          const { rows: [existente] } = await client.query(
            `SELECT id FROM empresas WHERE lower(razao_social) = lower($1) AND fonte_origem = 'hubspot_clientes' LIMIT 1`,
            [nome]
          );
          if (existente) {
            await client.query(`
              UPDATE empresas SET
                municipio     = COALESCE($1, municipio),
                telefone      = COALESCE($2, telefone),
                site_url      = COALESCE($3, site_url),
                atualizado_em = NOW()
              WHERE id = $4
            `, [municipio, telefone, site, existente.id]);
            empresa = { id: existente.id, inserido: false };
          } else {
            const { rows: [r] } = await client.query(`
              INSERT INTO empresas (
                razao_social, nome_fantasia,
                municipio, uf, telefone, site_url,
                segmento, fonte_origem, status_enriquecimento, prioridade
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
              RETURNING id, TRUE AS inserido
            `, [nome, nome, municipio, uf, telefone, site,
                'marcenaria', 'hubspot_clientes', 'pendente', 10]);
            empresa = r;
          }
        }

        if (empresa.inserido) inseridos++;
        else atualizados++;

        // Presenca digital (instagram)
        if (handle) {
          await client.query(`
            INSERT INTO presenca_digital (empresa_id, instagram_handle)
            VALUES ($1, $2)
            ON CONFLICT (empresa_id) DO UPDATE SET
              instagram_handle = EXCLUDED.instagram_handle
          `, [empresa.id, handle]);
        }

        // Data sources log
        await client.query(`
          INSERT INTO data_sources_log (entidade, entidade_id, campo, valor, fonte, confianca, agente)
          VALUES ('empresas',$1,'instagram_handle',$2,'hubspot',90,'import_csv')
        `, [empresa.id, handle]);

        // Timeline
        await client.query(`
          INSERT INTO timeline_eventos (entidade_tipo, entidade_id, tipo, descricao, origem)
          VALUES ('empresa',$1,'enriquecimento','Cliente importado do HubSpot via CSV','hubspot_clientes')
        `, [empresa.id]);

      } catch (err) {
        erros++;
        console.error(`  [AVISO] Erro em "${row.razao_social}": ${err.message}`);
      }
    }

    console.log('[OK] Importacao concluida!');
    console.log(`     Inseridos:   ${inseridos}`);
    console.log(`     Atualizados: ${atualizados}`);
    console.log(`     Erros:       ${erros}`);

    const { rows: [count] } = await client.query(
      'SELECT COUNT(*) as total FROM empresas WHERE deletado_em IS NULL'
    );
    console.log(`\n[INFO] Total no banco agora: ${count.total} empresas`);
    console.log('\n Proximos passos:');
    console.log('   curl http://localhost:4000/api/v1/dashboard/kpis -H "Authorization: Bearer SEU_TOKEN"');
    console.log('');

  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error('[ERRO FATAL]', err.message);
  process.exit(1);
});
