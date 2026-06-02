/**
 * GABSTER ATLAS — Importação da Base Receita Federal (v2)
 *
 * Campos capturados:
 *   Estabelecimentos → cnpj, nome_fantasia, data_abertura, cnae_principal,
 *                      cnaes_secundarios, logradouro, numero, complemento,
 *                      bairro, cep, municipio, uf, telefone, email
 *   Empresas         → razao_social, natureza_juridica, capital_social, porte
 *   Sócios           → nome, cpf_masked, qualificacao, data_entrada (→ tabela pessoas + empresa_pessoa)
 *
 * Passos:
 *   0 — Cria/recria _rf_temp com schema completo
 *   1 — Estabelecimentos*.zip → _rf_temp
 *   2 — Empresas*.zip        → UPDATE _rf_temp (razao_social, natureza, capital, porte)
 *   3 — _rf_temp             → empresas (upsert)
 *   3b— Socios*.zip          → pessoas + empresa_pessoa (upsert)
 *   4 — DROP _rf_temp
 *
 * Uso:
 *   node scripts/import-receita-federal.js "C:\Users\...\2026-03"
 *
 * Pré-requisito:
 *   npm install unzipper
 */

import 'dotenv/config';
import pg from 'pg';
import path from 'path';
import fs from 'fs';
import { createReadStream } from 'fs';

// ─── unzipper ────────────────────────────────────────────────────────────────
let unzipper;
try {
  unzipper = await import('unzipper');
} catch {
  console.error('\n[ERRO] Pacote "unzipper" nao encontrado. Execute: npm install unzipper\n');
  process.exit(1);
}

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const BATCH = 500;

// ─── CNAEs alvo ──────────────────────────────────────────────────────────────
const CNAES_ALVO = new Set([
  '3101200', '3102100', '3103900', '3329501',
  '1621800', '1622601', '1622602', '1622699', '1629301',
  '4754701', '4649404', '4671100', '4744002', '4615000',
  '7111100', '7119703', '7410202',
]);

const SEGMENTO = {
  '3101200': 'marcenaria', '3102100': 'marcenaria',
  '3103900': 'marcenaria', '3329501': 'marcenaria',
  '1621800': 'industria',  '1622601': 'industria',
  '1622602': 'industria',  '1622699': 'industria', '1629301': 'industria',
  '4754701': 'outro',      '4649404': 'outro',
  '4671100': 'outro',      '4744002': 'outro',     '4615000': 'outro',
  '7111100': 'arquiteto',  '7119703': 'arquiteto', '7410202': 'arquiteto',
};

// Porte RF → valores internos
// Códigos oficiais da Receita Federal (arquivo Empresas):
//   01 = Micro Empresa   → 'ME'
//   03 = Pequeno Porte   → 'EPP'
//   05 = Demais          → 'GRANDE'
//   MEI real = detectado via natureza_juridica 2135/2143 (override abaixo)
const PORTE_MAP = {
  '0': null,  '00': null,
  '1': 'ME',  '01': 'ME',    // Micro Empresa
  '3': 'EPP', '03': 'EPP',   // Empresa de Pequeno Porte
  '5': 'GRANDE', '05': 'GRANDE', // Demais (grande porte)
};

// Natureza jurídica MEI (detecta MEI pelo código quando porte não está disponível)
const NATUREZA_MEI = new Set(['2135', '2143']);

// ─── Helpers ──────────────────────────────────────────────────────────────────
const q = s => (s || '').replace(/^"|"$/g, '').trim() || null;

function formatCNPJ(b, o, d) {
  b = b.padStart(8, '0'); o = o.padStart(4, '0'); d = d.padStart(2, '0');
  return `${b.slice(0,2)}.${b.slice(2,5)}.${b.slice(5,8)}/${o}-${d}`;
}

function parseCapital(str) {
  if (!str) return null;
  const v = str.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(v);
  return isNaN(n) ? null : n;
}

function parseData(str) {
  // YYYYMMDD → DATE ou null
  if (!str || str.length < 8) return null;
  const s = str.replace(/\D/g, '');
  if (s.length !== 8) return null;
  const d = `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}`;
  return d === '0000-00-00' ? null : d;
}

/**
 * Streaming ZIP com pause/resume — suporta arquivos de qualquer tamanho.
 */
function processarZip(zipPath, onLinha) {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(zipPath).pipe(unzipper.ParseOne());
    let sobra = '';
    let processando = false;
    const fila = [];

    const processar = async () => {
      if (processando) return;
      processando = true;
      while (fila.length > 0) {
        const chunk = fila.shift();
        const texto = sobra + chunk.toString('latin1');
        const linhas = texto.split('\n');
        sobra = linhas.pop();
        for (const l of linhas) {
          const t = l.trim();
          if (t) await onLinha(t);
        }
        stream.resume();
      }
      processando = false;
    };

    stream.on('data', chunk => {
      stream.pause();
      fila.push(chunk);
      processar().catch(reject);
    });

    stream.on('end', async () => {
      while (processando || fila.length > 0) {
        await new Promise(r => setTimeout(r, 10));
      }
      if (sobra.trim()) await onLinha(sobra.trim()).catch(reject);
      resolve();
    });

    stream.on('error', reject);
  });
}

async function carregarMunicipios(rfDir) {
  const zipPath = path.join(rfDir, 'Municipios.zip');
  if (!fs.existsSync(zipPath)) return new Map();
  const mapa = new Map();
  await processarZip(zipPath, async linha => {
    const f = linha.split(';').map(q);
    if (f.length >= 2 && f[0] && f[1]) mapa.set(f[0], f[1]);
  });
  console.log(`[INFO] ${mapa.size} municipios carregados.\n`);
  return mapa;
}

// ─── Passo 0: Recriar _rf_temp com schema completo ───────────────────────────
async function prepararTabelaTemp() {
  const client = await pool.connect();
  try {
    // DROP + CREATE garante que o schema seja sempre o mais atualizado
    await client.query('DROP TABLE IF EXISTS _rf_temp');
    await client.query(`
      CREATE TABLE _rf_temp (
        cnpj_basico       TEXT PRIMARY KEY,
        cnpj              TEXT NOT NULL,
        nome_fantasia     TEXT,
        razao_social      TEXT,
        -- Dados Estabelecimentos
        data_abertura     DATE,
        cnae              TEXT NOT NULL,
        cnaes_secundarios TEXT,
        logradouro        TEXT,
        numero            TEXT,
        complemento       TEXT,
        bairro            TEXT,
        cep               TEXT,
        municipio         TEXT,
        uf                CHAR(2),
        telefone          TEXT,
        email             TEXT,
        -- Dados Empresas
        natureza_juridica TEXT,
        capital_social    NUMERIC(15,2),
        porte_rf          TEXT,
        -- Controle
        segmento          TEXT NOT NULL,
        prioridade        INT DEFAULT 5
      )
    `);
    console.log('[OK] Tabela _rf_temp recriada com schema completo.');
  } finally {
    client.release();
  }
}

// ─── Passo 1: Estabelecimentos → _rf_temp ────────────────────────────────────
async function passo1Estabelecimentos(rfDir, municipios) {
  const arquivos = fs.readdirSync(rfDir)
    .filter(f => /^Estabelecimentos\d+\.zip$/i.test(f)).sort();

  console.log(`\n[Passo 1] ${arquivos.length} arquivo(s) de Estabelecimentos.\n`);

  let totalBanco = 0;

  for (const arquivo of arquivos) {
    const zipPath = path.join(rfDir, arquivo);
    let lote = [];
    let matchesArq = 0;

    const flush = async () => {
      if (!lote.length) return;
      const client = await pool.connect();
      try {
        const cols = [
          'cnpj_basico','cnpj','nome_fantasia','data_abertura',
          'cnae','cnaes_secundarios',
          'logradouro','numero','complemento','bairro','cep',
          'municipio','uf','telefone','email',
          'segmento','prioridade'
        ];
        const nCols = cols.length;
        const vals = lote.map((_, i) => {
          const b = i * nCols;
          return `(${cols.map((_, j) => `$${b + j + 1}`).join(',')})`;
        }).join(',');
        const params = lote.flatMap(r => cols.map(c => r[c] ?? null));
        await client.query(`
          INSERT INTO _rf_temp (${cols.join(',')})
          VALUES ${vals}
          ON CONFLICT (cnpj_basico) DO NOTHING
        `, params);
      } finally {
        client.release();
      }
      totalBanco += lote.length;
      lote = [];
    };

    process.stdout.write(`  ${arquivo}... `);

    await processarZip(zipPath, async linha => {
      const f = linha.split(';').map(q);
      // Layout Estabelecimentos (0-indexed):
      // 0=cnpj_basico 1=ordem 2=dv 3=matriz_filial 4=nome_fantasia
      // 5=sit_cadastral 6=data_sit 7=motivo 8=cidade_exterior 9=pais
      // 10=data_inicio_atividade 11=cnae_principal 12=cnaes_secundarios
      // 13=tipo_logradouro 14=logradouro 15=numero 16=complemento
      // 17=bairro 18=cep 19=uf 20=municipio_cod
      // 21=ddd1 22=tel1 23=ddd2 24=tel2 25=ddd_fax 26=fax 27=email
      if (f.length < 21) return;
      const cnae = f[11];
      if (!CNAES_ALVO.has(cnae)) return;
      if (f[5] !== '02') return; // apenas ATIVAS

      const basico    = f[0];
      const mNome     = municipios.get(f[20]);
      const municipio = mNome
        ? mNome.charAt(0) + mNome.slice(1).toLowerCase()
        : null;

      // Logradouro = tipo + nome (ex: "RUA DAS FLORES" → "Rua das flores")
      const tipoLog = f[13] || '';
      const nomeLog = f[14] || '';
      const logradouro = (tipoLog || nomeLog)
        ? `${tipoLog} ${nomeLog}`.trim().toLowerCase()
            .replace(/\b\w/g, c => c.toUpperCase())
        : null;

      // CEP sem máscara
      const cep = f[18] ? f[18].replace(/\D/g, '').padStart(8, '0') || null : null;

      // CNAEs secundários (campo 12, valores separados por vírgula na RF)
      const cnaesSecStr = f[12] || null;

      lote.push({
        cnpj_basico:       basico,
        cnpj:              formatCNPJ(basico, f[1], f[2]),
        nome_fantasia:     f[4] || null,
        data_abertura:     parseData(f[10]),
        cnae,
        cnaes_secundarios: cnaesSecStr,
        logradouro,
        numero:            f[15] || null,
        complemento:       f[16] || null,
        bairro:            f[17] ? f[17].toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : null,
        cep,
        municipio,
        uf:                f[19]?.length === 2 ? f[19].toUpperCase() : null,
        telefone:          f[21] && f[22] ? `(${f[21]}) ${f[22]}` : null,
        email:             f[27] || null,
        segmento:          SEGMENTO[cnae] || 'outro',
        prioridade:        cnae === '3101200' ? 10 : (['7111100','7410202'].includes(cnae) ? 8 : 5),
      });
      matchesArq++;

      if (lote.length >= BATCH) await flush();
    });

    await flush();
    console.log(`${matchesArq.toLocaleString('pt-BR')} matches. Total: ${totalBanco.toLocaleString('pt-BR')}`);
  }

  return totalBanco;
}

// ─── Passo 2: Empresas → razão social + natureza + capital + porte ───────────
async function passo2Empresas(rfDir) {
  const arquivos = fs.readdirSync(rfDir)
    .filter(f => /^Empresas\d+\.zip$/i.test(f)).sort();

  console.log(`\n[Passo 2] ${arquivos.length} arquivo(s) de Empresas.\n`);

  let totalAtualizados = 0;

  for (const arquivo of arquivos) {
    const zipPath = path.join(rfDir, arquivo);
    let lote = [];
    let matchesArq = 0;

    const flush = async () => {
      if (!lote.length) return;
      const client = await pool.connect();
      try {
        // UPDATE apenas onde já existe na _rf_temp
        const vals = lote.map((_, i) =>
          `($${i*5+1},$${i*5+2},$${i*5+3},$${i*5+4}::NUMERIC,$${i*5+5})`
        ).join(',');
        const params = lote.flatMap(r => [
          r.basico, r.razao_social, r.natureza_juridica, r.capital_social, r.porte_rf
        ]);
        const { rowCount } = await client.query(`
          UPDATE _rf_temp
          SET
            razao_social      = COALESCE(_rf_temp.razao_social, v.razao_social),
            natureza_juridica = v.natureza_juridica,
            capital_social    = v.capital_social,
            porte_rf          = v.porte_rf
          FROM (VALUES ${vals}) AS v(cnpj_basico, razao_social, natureza_juridica, capital_social, porte_rf)
          WHERE _rf_temp.cnpj_basico = v.cnpj_basico
        `, params);
        matchesArq += rowCount;
        totalAtualizados += rowCount;
      } finally {
        client.release();
      }
      lote = [];
    };

    process.stdout.write(`  ${arquivo}... `);

    await processarZip(zipPath, async linha => {
      // Layout Empresas (0-indexed):
      // 0=cnpj_basico 1=razao_social 2=natureza_juridica
      // 3=qualif_responsavel 4=capital_social 5=porte 6=ente_federativo
      const f = linha.split(';').map(q);
      if (f.length < 2 || !f[0]) return;

      const basico   = f[0];
      const capital  = parseCapital(f[4]);
      const porteRaw = (f[5] || '').trim();
      let porte      = PORTE_MAP[porteRaw] ?? null;

      // Detecta MEI pela natureza jurídica quando porte não identifica
      const natureza = f[2] || null;
      if (!porte && natureza && NATUREZA_MEI.has(natureza)) porte = 'MEI';

      lote.push({
        basico,
        razao_social:      f[1] || null,
        natureza_juridica: natureza,
        capital_social:    capital,
        porte_rf:          porte,
      });

      if (lote.length >= BATCH) await flush();
    });

    await flush();
    console.log(`${matchesArq.toLocaleString('pt-BR')} atualizados.`);
  }

  console.log(`\n[INFO] Empresas enriquecidas: ${totalAtualizados.toLocaleString('pt-BR')}`);
}

// ─── Passo 3: _rf_temp → empresas (upsert completo) ──────────────────────────
async function passo3ImportarEmpresas() {
  const client = await pool.connect();
  console.log('\n[Passo 3] Importando de _rf_temp para empresas...');

  try {
    const { rows: [c] } = await client.query('SELECT COUNT(*) as total FROM _rf_temp');
    const total = Number(c.total);
    console.log(`[INFO] ${total.toLocaleString('pt-BR')} registros para importar.\n`);

    let offset = 0, inseridos = 0, atualizados = 0;

    while (offset < total) {
      const { rows } = await client.query(
        `SELECT * FROM _rf_temp ORDER BY cnpj_basico LIMIT $1 OFFSET $2`,
        [BATCH, offset]
      );
      if (!rows.length) break;

      await client.query('BEGIN');
      for (const r of rows) {
        const nome = r.razao_social || r.nome_fantasia || `CNPJ ${r.cnpj}`;

        // Converte CNAEs secundários de string CSV para array JSONB
        let cnaesSecArray = '[]';
        if (r.cnaes_secundarios) {
          const arr = r.cnaes_secundarios
            .split(',')
            .map(s => s.trim())
            .filter(s => s && s !== '0' && /^\d+$/.test(s));
          cnaesSecArray = JSON.stringify(arr);
        }

        const { rows: [res] } = await client.query(`
          INSERT INTO empresas (
            cnpj, razao_social, nome_fantasia,
            data_abertura, natureza_juridica, capital_social, porte,
            cnae_principal_codigo, cnaes_secundarios,
            logradouro, numero, complemento, bairro, cep,
            municipio, uf, telefone, email,
            segmento, fonte_origem, status_enriquecimento, prioridade
          )
          VALUES (
            $1,$2,$3,
            $4,$5,$6,$7,
            $8,$9::jsonb,
            $10,$11,$12,$13,$14,
            $15,$16,$17,$18,
            $19,$20,$21,$22
          )
          ON CONFLICT (cnpj) DO UPDATE SET
            razao_social      = COALESCE(EXCLUDED.razao_social,      empresas.razao_social),
            nome_fantasia     = COALESCE(EXCLUDED.nome_fantasia,      empresas.nome_fantasia),
            data_abertura     = COALESCE(EXCLUDED.data_abertura,      empresas.data_abertura),
            natureza_juridica = COALESCE(EXCLUDED.natureza_juridica,  empresas.natureza_juridica),
            capital_social    = COALESCE(EXCLUDED.capital_social,     empresas.capital_social),
            porte             = COALESCE(EXCLUDED.porte,              empresas.porte),
            cnae_principal_codigo = EXCLUDED.cnae_principal_codigo,
            cnaes_secundarios = EXCLUDED.cnaes_secundarios,
            logradouro        = COALESCE(EXCLUDED.logradouro,         empresas.logradouro),
            numero            = COALESCE(EXCLUDED.numero,             empresas.numero),
            complemento       = COALESCE(EXCLUDED.complemento,        empresas.complemento),
            bairro            = COALESCE(EXCLUDED.bairro,             empresas.bairro),
            cep               = COALESCE(EXCLUDED.cep,                empresas.cep),
            municipio         = COALESCE(EXCLUDED.municipio,          empresas.municipio),
            uf                = COALESCE(EXCLUDED.uf,                 empresas.uf),
            telefone          = COALESCE(EXCLUDED.telefone,           empresas.telefone),
            email             = COALESCE(EXCLUDED.email,              empresas.email),
            atualizado_em     = NOW()
          RETURNING (xmax = 0) AS inserido
        `, [
          r.cnpj, nome, r.nome_fantasia,
          r.data_abertura, r.natureza_juridica, r.capital_social, r.porte_rf,
          r.cnae, cnaesSecArray,
          r.logradouro, r.numero, r.complemento, r.bairro, r.cep,
          r.municipio, r.uf, r.telefone, r.email,
          r.segmento, 'receita_federal', 'pendente', r.prioridade,
        ]);

        if (res.inserido) {
          inseridos++;
          await client.query(`
            INSERT INTO timeline_eventos
              (entidade_tipo, entidade_id, tipo, descricao, origem)
            SELECT 'empresa', id, 'enriquecimento',
              'Importada da base Receita Federal', 'receita_federal'
            FROM empresas WHERE cnpj = $1
          `, [r.cnpj]);
        } else {
          atualizados++;
        }
      }
      await client.query('COMMIT');

      offset += rows.length;
      const pct = Math.min(100, Math.round(offset / total * 100));
      process.stdout.write(`\r  ${pct}% — ${offset.toLocaleString('pt-BR')} / ${total.toLocaleString('pt-BR')}  `);
    }

    console.log('\n');
    console.log('[OK] Importacao concluida!');
    console.log(`     Novas:       ${inseridos.toLocaleString('pt-BR')}`);
    console.log(`     Atualizadas: ${atualizados.toLocaleString('pt-BR')}`);

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Passo 3b: Sócios → pessoas + empresa_pessoa ─────────────────────────────
async function passo3bSocios(rfDir) {
  const arquivos = fs.readdirSync(rfDir)
    .filter(f => /^Socios\d+\.zip$/i.test(f)).sort();

  if (!arquivos.length) {
    console.log('\n[Passo 3b] Nenhum arquivo Socios*.zip encontrado. Pulando.\n');
    return;
  }

  console.log(`\n[Passo 3b] ${arquivos.length} arquivo(s) de Socios.\n`);

  // Carrega mapa cnpj_basico → empresa_id das empresas já importadas
  process.stdout.write('  Carregando mapa CNPJ basico → empresa_id... ');
  const clientMap = await pool.connect();
  let empresaMap;
  try {
    const { rows } = await clientMap.query(`
      SELECT id,
        LEFT(REGEXP_REPLACE(cnpj, '[^0-9]', '', 'g'), 8) AS basico
      FROM empresas
      WHERE deletado_em IS NULL AND fonte_origem = 'receita_federal'
    `);
    empresaMap = new Map(rows.map(r => [r.basico, r.id]));
    console.log(`${empresaMap.size.toLocaleString('pt-BR')} empresas mapeadas.`);
  } finally {
    clientMap.release();
  }

  // Qualificações de sócio mais comuns (código RF → descrição curta)
  const QUALIF = {
    '05': 'Administrador', '08': 'Conselheiro de Administração',
    '10': 'Diretor', '16': 'Presidente', '21': 'Sócio',
    '22': 'Sócio Ostensivo', '37': 'Sócio Pessoa Jurídica',
    '49': 'Sócio-Administrador', '65': 'Titular PF',
    '66': 'Titular PF (Estrangeiro)', '67': 'Sócio Pessoa Física',
  };

  let totalInseridos = 0;

  for (const arquivo of arquivos) {
    const zipPath = path.join(rfDir, arquivo);
    let lote = [];
    let matchesArq = 0;

    const flush = async () => {
      if (!lote.length) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        for (const s of lote) {
          const empresaId = empresaMap.get(s.cnpj_basico);
          if (!empresaId) continue;

          // Upsert pessoa (identifica pelo nome + empresa — sem CPF real disponível)
          const { rows: [p] } = await client.query(`
            INSERT INTO pessoas (tipo, nome, cpf, fonte, confianca)
            VALUES ('socio', $1, $2, 'receita_federal', 70)
            ON CONFLICT DO NOTHING
            RETURNING id
          `, [s.nome, s.cpf_masked || null]);

          // Se não inseriu (conflito), busca pelo nome
          let pessoaId = p?.id;
          if (!pessoaId) {
            const { rows: [ex] } = await client.query(
              `SELECT id FROM pessoas WHERE nome = $1 AND fonte = 'receita_federal' LIMIT 1`,
              [s.nome]
            );
            pessoaId = ex?.id;
          }

          if (!pessoaId) continue;

          const cargo = QUALIF[s.qualificacao] || `Qualif. ${s.qualificacao}`;

          await client.query(`
            INSERT INTO empresa_pessoa
              (empresa_id, pessoa_id, tipo_relacao, cargo, desde, ativo)
            VALUES ($1, $2, 'socio', $3, $4, true)
            ON CONFLICT (empresa_id, pessoa_id, tipo_relacao) DO UPDATE SET
              cargo     = EXCLUDED.cargo,
              desde     = COALESCE(EXCLUDED.desde, empresa_pessoa.desde)
          `, [
            empresaId, pessoaId, cargo,
            parseData(s.data_entrada)
          ]);

          totalInseridos++;
          matchesArq++;
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      lote = [];
    };

    process.stdout.write(`  ${arquivo}... `);

    await processarZip(zipPath, async linha => {
      // Layout Sócios (0-indexed):
      // 0=cnpj_basico 1=identificador(1=PJ,2=PF,3=Estrangeiro)
      // 2=nome 3=cpf_cnpj_masked 4=qualificacao
      // 5=data_entrada 6=pais 7=cpf_representante 8=nome_representante
      // 9=qualif_representante 10=faixa_etaria
      const f = linha.split(';').map(q);
      if (f.length < 3 || !f[0] || !f[2]) return;
      if (!empresaMap.has(f[0])) return; // filtra só empresas do nosso banco

      lote.push({
        cnpj_basico:  f[0],
        nome:         f[2],
        cpf_masked:   f[3] || null,
        qualificacao: f[4] || null,
        data_entrada: f[5] || null,
      });

      if (lote.length >= BATCH) await flush();
    });

    await flush();
    console.log(`${matchesArq.toLocaleString('pt-BR')} socios vinculados.`);
  }

  console.log(`\n[INFO] Total de vínculos sócio-empresa criados: ${totalInseridos.toLocaleString('pt-BR')}`);
}

// ─── Passo 3c: Simples Nacional → opcao_mei ──────────────────────────────────
//
// Layout do arquivo Simples*.zip (separado por ';', sem cabeçalho):
//   0=cnpj_basico  1=opcao_simples  2=data_opcao_simples  3=data_exclusao_simples
//   4=opcao_mei    5=data_opcao_mei 6=data_exclusao_mei
//
// opcao_mei = 'S' → empresa É MEI (porte deve ser 'MEI')
// opcao_mei = 'N' → empresa NÃO é MEI (se tiver porte='MEI' pelo natureza, corrige para 'ME')
//
async function passo3cSimples(rfDir) {
  const arquivos = fs.readdirSync(rfDir)
    .filter(f => /^Simples\d*\.zip$/i.test(f)).sort();

  if (!arquivos.length) {
    console.log('\n[Passo 3c] Nenhum arquivo Simples*.zip encontrado. Pulando.');
    console.log('           (Para corrigir MEI, inclua o arquivo Simples na pasta RF)\n');
    return;
  }

  console.log(`\n[Passo 3c] ${arquivos.length} arquivo(s) de Simples Nacional (opcao_mei).\n`);

  let atualizadosMei = 0, atualizadosNaoMei = 0;

  // Mapa cnpj_basico → empresa_id (apenas empresas do banco)
  const clientMap = await pool.connect();
  let empresaMap;
  try {
    const { rows } = await clientMap.query(`
      SELECT id, LEFT(REGEXP_REPLACE(cnpj, '[^0-9]', '', 'g'), 8) AS basico
      FROM empresas WHERE deletado_em IS NULL AND fonte_origem = 'receita_federal'
    `);
    empresaMap = new Map(rows.map(r => [r.basico, r.id]));
  } finally {
    clientMap.release();
  }

  for (const arquivo of arquivos) {
    const zipPath = path.join(rfDir, arquivo);
    let loteMei = [], loteNaoMei = [];

    const flush = async () => {
      if (loteMei.length) {
        await pool.query(`
          UPDATE empresas
          SET opcao_mei = TRUE,
              porte     = 'MEI',
              atualizado_em = NOW()
          WHERE id = ANY($1::uuid[])
        `, [loteMei]);
        atualizadosMei += loteMei.length;
        loteMei = [];
      }
      if (loteNaoMei.length) {
        // opcao_mei = N: garante que o porte NÃO seja MEI (se estiver, corrige para ME)
        await pool.query(`
          UPDATE empresas
          SET opcao_mei = FALSE,
              porte     = CASE WHEN porte = 'MEI' THEN 'ME' ELSE porte END,
              atualizado_em = NOW()
          WHERE id = ANY($1::uuid[])
        `, [loteNaoMei]);
        atualizadosNaoMei += loteNaoMei.length;
        loteNaoMei = [];
      }
    };

    await processarZip(zipPath, async linha => {
      const f = linha.split(';').map(q);
      if (f.length < 5 || !f[0]) return;
      const basico    = f[0].replace(/\D/g, '').slice(0, 8);
      const opcaoMei  = (f[4] || '').toUpperCase();  // 'S' ou 'N'
      const empresaId = empresaMap.get(basico);
      if (!empresaId) return;

      if (opcaoMei === 'S') {
        loteMei.push(empresaId);
      } else if (opcaoMei === 'N') {
        loteNaoMei.push(empresaId);
      }

      if (loteMei.length + loteNaoMei.length >= BATCH) await flush();
    });

    await flush();
    console.log(`${arquivo}: ${atualizadosMei} MEI confirmados, ${atualizadosNaoMei} não-MEI corrigidos.`);
  }
}

// ─── Passo 4: Limpar temp ─────────────────────────────────────────────────────
async function passo4Limpar() {
  const client = await pool.connect();
  try {
    await client.query('DROP TABLE IF EXISTS _rf_temp');
    console.log('[OK] Tabela temporaria removida.\n');
  } finally {
    client.release();
  }
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function main() {
  const rfDir = process.argv[2];

  console.log('\n================================================');
  console.log(' GABSTER ATLAS — Base Receita Federal (v2)');
  console.log('================================================\n');

  if (!rfDir || !fs.existsSync(rfDir)) {
    console.error('[ERRO] Informe o caminho da pasta com os ZIPs da RF.');
    console.error('       Uso: node scripts/import-receita-federal.js "C:\\...\\2026-03"');
    process.exit(1);
  }

  console.log(`[INFO] Pasta: ${rfDir}`);
  console.log('[INFO] Campos: cnpj, razão social, data abertura, natureza jurídica,');
  console.log('               capital social, porte, endereço completo, CNAEs, sócios');
  console.log('[INFO] Filtro: ATIVAS + CNAEs de marcenaria/arquitetura/indústria\n');

  const municipios = await carregarMunicipios(rfDir);
  await prepararTabelaTemp();
  await passo1Estabelecimentos(rfDir, municipios);
  await passo2Empresas(rfDir);
  await passo3ImportarEmpresas();
  await passo3bSocios(rfDir);
  await passo3cSimples(rfDir);   // ← lê Simples.zip para definir opcao_mei corretamente
  await passo4Limpar();

  const client = await pool.connect();
  const { rows: [cnt] } = await client.query(
    "SELECT COUNT(*) as total FROM empresas WHERE deletado_em IS NULL"
  );
  const { rows: [socios] } = await client.query(
    "SELECT COUNT(*) as total FROM empresa_pessoa WHERE tipo_relacao = 'socio'"
  );
  client.release();
  await pool.end();

  console.log('================================================');
  console.log(` Total empresas no banco: ${Number(cnt.total).toLocaleString('pt-BR')}`);
  console.log(` Total vínculos de sócios: ${Number(socios.total).toLocaleString('pt-BR')}`);
  console.log('================================================\n');
  console.log(' Proximos passos:');
  console.log('   1. Atlas: http://localhost:5173');
  console.log('   2. Score: node scripts/calcular-scores.js\n');
}

main().catch(err => {
  console.error('\n[ERRO FATAL]', err.message);
  pool.end().catch(() => {});
  process.exit(1);
});
