/**
 * GABSTER ATLAS — Agente de Enriquecimento via CAU-BR
 *
 * Busca dados de registro profissional de arquitetos no
 * portal "Ache um Arquiteto": https://acheumarquiteto.caubr.gov.br/
 *
 * Estratégia de matching: Nome da Empresa + Município para evitar
 * invalidar registros de arquitetos homônimos em outras cidades.
 *
 * Dados coletados:
 *   - Número de registro CAU
 *   - Situação do registro (Ativo, Suspenso, Cancelado, etc.)
 *   - Título / Tipo de profissional
 *   - Especialidades
 *   - UF de registro
 *   - Município
 */

import {
  chromium as chromiumBase,
  type Browser,
  type BrowserContext,
  type Page,
} from 'playwright';
import { pool } from '../db/index.js';
import { logBus } from '../services/log-stream.service.js';

// ─── Tipos ────────────────────────────────────────────────────

export interface CauRegistro {
  nome: string;
  numeroRegistro: string;
  situacao: string;
  titulo: string | null;
  especialidades: string[];
  municipio: string | null;
  uf: string | null;
}

export interface CauEnrichmentResult {
  pessoaId: string;
  nome: string;
  registro: CauRegistro | null;
  erros: string[];
}

// ─── Estado do agente ─────────────────────────────────────────

export interface CauProgress {
  rodando: boolean;
  pararLote: boolean;
  total: number;
  processados: number;
  ok: number;
  erros: number;
  semRegistro: number;
  iniciadoEm: Date | null;
}

export const progressoCau: CauProgress = {
  rodando: false,
  pararLote: false,
  total: 0,
  processados: 0,
  ok: 0,
  erros: 0,
  semRegistro: 0,
  iniciadoEm: null,
};

// ─── Browser ──────────────────────────────────────────────────

let _browser: Browser | null = null;
let _cauPage: import('playwright').Page | null = null;  // página persistente — não fecha entre buscas

async function getBrowser(): Promise<Browser> {
  if (!_browser || !_browser.isConnected()) {
    _browser = await chromiumBase.launch({
      headless: false,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1280,900'],
    });
    _cauPage = null; // browser novo → página inválida
  }
  return _browser;
}

async function getCauPage(ctx: BrowserContext): Promise<import('playwright').Page> {
  if (!_cauPage || _cauPage.isClosed()) {
    _cauPage = await ctx.newPage();
    console.log('[cau] 🏛️ Página CAU-BR criada (persistente)');
  }
  return _cauPage;
}

export async function fecharBrowserCau(): Promise<void> {
  _cauPage = null;
  if (_browser) {
    await _browser.close().catch(() => {});
    _browser = null;
  }
}

// ─── Helpers ──────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function randomDelay(min = 1500, max = 3000): Promise<void> {
  return delay(min + Math.random() * (max - min));
}

/** Normaliza texto para comparação: minúsculas, sem acentos, sem pontuação */
function normalizar(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Verifica se dois nomes têm sobreposição suficiente para ser considerado o mesmo */
function nomeCompativel(nomeBusca: string, nomeResultado: string): boolean {
  const a = normalizar(nomeBusca);
  const b = normalizar(nomeResultado);
  if (a === b) return true;
  // Verifica se todas as palavras significativas do nome buscado estão no resultado
  const palavrasA = a.split(/\s+/).filter(p => p.length > 2);
  const matchCount = palavrasA.filter(p => b.includes(p)).length;
  return matchCount >= Math.max(1, Math.floor(palavrasA.length * 0.6));
}

/** Verifica se os municípios são compatíveis */
function municipioCompativel(municipioBusca: string | null, municipioResultado: string | null): boolean {
  if (!municipioBusca || !municipioResultado) return true; // sem dado = aceita
  const a = normalizar(municipioBusca);
  const b = normalizar(municipioResultado);
  return b.includes(a) || a.includes(b);
}

// ─── Busca no CAU-BR ──────────────────────────────────────────

const CAU_URL = 'https://acheumarquiteto.caubr.gov.br/';

/**
 * Converte o nome ou handle do Instagram em um nome legível para busca no CAU.
 * Ex: "lidia.arantes.arquitetura" → "lidia arantes arquitetura"
 * Ex: "@studio_arantes" → "studio arantes"
 */
function limparNomeCau(nome: string, instagramUrl?: string | null): string {
  // Extrai o handle do Instagram se disponível
  const handle = instagramUrl
    ? instagramUrl.replace(/^https?:\/\/(?:www\.)?instagram\.com\//, '').replace(/\/$/, '')
    : null;

  // Usa o nome armazenado (pode ser display name como "Studio Arantes Arquitetura")
  let termo = nome.replace(/^@/, '').trim();

  // Se parece um handle (sem espaços, com pontos/underscores), converte para palavras
  if (!/\s/.test(termo)) {
    termo = termo
      .replace(/[._-]+/g, ' ')
      .replace(/\b(arq|arch|arquitetura|studio|design|interiores|decor)\b/gi, m => m)
      .trim();
  }

  // Normaliza
  return termo
    .normalize('NFD').replace(/[̀-ͯ]/g, '')  // remove acentos
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Busca uma empresa de arquitetura no portal CAU-BR.
 * Seleciona o filtro "Empresa", preenche o nome e o estado, clica em Procurar.
 */
export async function buscarCau(
  ctx: BrowserContext,
  nome: string,
  uf: string,
  municipio?: string | null,
): Promise<CauRegistro | null> {
  const page = await getCauPage(ctx);
  try {
    await page.goto(CAU_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await randomDelay(2000, 3500);

    // ── 1. Seleciona o modo de busca correto ──────────────────
    // CNPJ (14 dígitos) → modo "Empresa" (escritórios de arquitetura)
    // Nome/texto       → modo "Profissional" (arquitetos pessoa física)
    const isCnpj = /^\d{14}$/.test(nome.replace(/\D/g, ''));
    const modoAlvo = isCnpj ? 'empresa' : 'profissional';

    // Usa jQuery para ativar o radio E disparar os handlers que mostram os campos
    const radioOk = await page.evaluate((modo) => {
      const $ = (window as Record<string, unknown>).jQuery as ((s: string) => {
        length: number;
        prop: (p: string, v: boolean) => typeof $;
        trigger: (e: string) => typeof $;
        change: () => typeof $;
      }) | undefined;

      // Tenta via jQuery (mais confiável para handlers de visibilidade)
      if ($) {
        const radios = $('input[type="radio"]');
        let encontrou = false;
        radios.each(function(this: HTMLInputElement) {
          const lbl = document.querySelector(`label[for="${this.id}"]`);
          if (lbl && new RegExp(modo, 'i').test(lbl.textContent || '')) {
            $(this).prop('checked', true).trigger('change').change();
            encontrou = true;
            return false; // break
          }
        });
        if (encontrou) return 'jquery-radio-' + modo;
      }

      // Fallback: DOM direto + eventos customizados
      const labels = Array.from(document.querySelectorAll('label'));
      const lbl = labels.find(l => new RegExp(modo, 'i').test(l.textContent || ''));
      if (lbl) {
        lbl.click();
        // Força o radio associado via change event
        const radioId = lbl.getAttribute('for');
        if (radioId) {
          const radio = document.getElementById(radioId) as HTMLInputElement;
          if (radio) {
            radio.checked = true;
            radio.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        return 'dom-' + modo;
      }
      return 'nao-encontrado';
    }, modoAlvo);
    console.log(`[cau] Modo: ${radioOk}`);
    await randomDelay(1000, 1500); // aguarda UI atualizar após mudança de modo

    // ── 2. Preenche CNPJ no campo correto ─────────────────────
    // Quando "Empresa" está selecionado, os campos são:
    //   [0] nome da empresa  [1] CNPJ  [2] Registro CAU
    // O CNPJ vai no campo específico, não no de nome.
    // isCnpj já declarado acima
    const allInputs = await page.$$('input[type="text"], input[placeholder]');
    console.log(`[cau] Inputs visíveis: ${allInputs.length}`);

    if (isCnpj) {
      // O campo CNPJ pode estar oculto quando "Profissional" está selecionado.
      // Usamos { force: true } para preencher mesmo que não esteja visível,
      // e também tentamos via JavaScript puro como fallback.
      const cnpjVal = nome.replace(/\D/g, '');
      const preencheu = await page.evaluate((val) => {
        const el = document.querySelector('input[name="cnpj"], input[placeholder="CNPJ"]') as HTMLInputElement | null;
        if (el) {
          el.value = val;
          el.dispatchEvent(new Event('input',  { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        return false;
      }, cnpjVal);

      if (preencheu) {
        console.log('[cau] ✓ CNPJ preenchido via JS:', cnpjVal);
      } else {
        // Fallback: Playwright com force (bypassa visibilidade)
        await page.locator('input[name="cnpj"], input[placeholder*="CNPJ"]').first().fill(cnpjVal, { force: true });
        console.log('[cau] ✓ CNPJ preenchido via force:', cnpjVal);
      }
    } else {
      // Busca por nome — usa o primeiro campo (nome da empresa)
      const nomeVal = nome;
      const preencheu = await page.evaluate((val) => {
        const inputs = Array.from(document.querySelectorAll('input[type="text"]')) as HTMLInputElement[];
        const first = inputs.find(i => !['cnpj','registro','cau'].includes((i.name || i.placeholder || '').toLowerCase()));
        if (first) { first.value = val; first.dispatchEvent(new Event('input', { bubbles: true })); return true; }
        return false;
      }, nomeVal);
      if (!preencheu) {
        await page.locator('input[type="text"]').first().fill(nomeVal, { force: true });
      }
      console.log('[cau] ✓ Nome preenchido');
    }
    await randomDelay(400, 700);

    // ── 3. Seleciona UF — Select2 via JavaScript ──────────────
    // O <select id="uf"> usa Select2+jQuery. A forma mais confiável é
    // forçar o valor via JS sem tentar interagir com a UI do Select2.
    const ufOk = await page.evaluate((ufValue) => {
      try {
        // Tenta via jQuery/Select2 (método oficial)
        const jq = (window as Record<string, unknown>).jQuery as ((s: string) => {
          val: (v: string) => { trigger: (e: string) => typeof jq };
          length: number;
        }) | undefined;

        if (jq && jq('#uf').length) {
          jq('#uf').val(ufValue).trigger('change');
          return 'jquery-select2';
        }

        // Fallback: força via DOM nativo
        const sel = document.querySelector('select#uf') as HTMLSelectElement | null;
        if (sel) {
          // Verifica se a opção existe
          const opt = Array.from(sel.options).find(o => o.value === ufValue || o.text === ufValue);
          if (opt) {
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            sel.dispatchEvent(new Event('input',  { bubbles: true }));
            return 'dom-select';
          }
        }
        return false;
      } catch (e) {
        return 'error: ' + String(e);
      }
    }, uf.toUpperCase());

    console.log(`[cau] UF "${uf}": ${ufOk || 'não configurada'}`);
    await randomDelay(400, 600);

    // Fecha qualquer dropdown aberto (Select2 pode ter aberto ao trigger)
    await page.keyboard.press('Escape').catch(() => {});
    await randomDelay(300, 500);

    // Verifica se UF foi selecionada visualmente (texto do Select2 mudou)
    const ufVisivel = await page.evaluate(() => {
      const s2text = document.querySelector('#select2-uf-container, .select2-selection__rendered');
      return s2text?.textContent?.trim() || '';
    });
    console.log(`[cau] UF visível no Select2: "${ufVisivel}"`);

    // ── 4. Clica em PROCURAR ──────────────────────────────────
    // Usa page.evaluate para clicar no botão via JS (bypassa problemas de visibilidade)
    const procurarOk = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btn = btns.find(b => /procurar/i.test(b.textContent || ''));
      if (btn) { btn.click(); return true; }
      // Fallback: submit do form
      const form = document.querySelector('form');
      if (form) { form.submit(); return 'form-submit'; }
      return false;
    });
    console.log(`[cau] PROCURAR: ${procurarOk}`);
    await randomDelay(200, 400);

    await randomDelay(2500, 4500);
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

    // Extrai resultados da tabela/lista
    const bodyText = await page.evaluate(() => document.body.innerText);
    console.log(`[cau] "${nome}" (${uf}) → corpo (800 chars): ${bodyText.slice(0, 800).replace(/\n/g, ' ')}`);

    // Tenta extrair dados via tabela
    const registros: CauRegistro[] = await page.evaluate((ufParam: string) => {
      const rows = Array.from(document.querySelectorAll('tr, .resultado, .card, [class*="result"]'));
      const results: CauRegistro[] = [];

      // Lista de UFs brasileiras para identificar estado no texto
      const UFS = ['AC','AL','AM','AP','BA','CE','DF','ES','GO','MA','MG','MS','MT','PA','PB','PE','PI','PR','RJ','RN','RO','RR','RS','SC','SE','SP','TO'];

      for (const row of rows) {
        const text = (row as HTMLElement).innerText || '';
        if (text.trim().length < 10) continue;

        // Procura número de registro (padrão: A-XXXXXX-X ou só números)
        const numMatch = text.match(/[A-Z]-?\d{5,7}-?\d/i) || text.match(/\b\d{6,8}\b/);
        if (!numMatch) continue;

        const linhas = text.split(/\n/).map((l: string) => l.trim()).filter(Boolean);

        // Estratégia 1: padrão "Cidade/UF" ou "Cidade - UF" (mais confiável)
        let ufEncontrada: string | null = null;
        let municipioEncontrado: string | null = null;

        const localSlash = text.match(/([A-ZÁÉÍÓÚÂÊÎÔÛÀÃÕA-Za-záéíóúâêîôûàãõ][^/\n]{2,40})\/([A-Z]{2})\b/);
        const localDash  = text.match(/([A-ZÁÉÍÓÚÂÊÎÔÛÀÃÕA-Za-záéíóúâêîôûàãõ][^–\-\n]{2,40})\s*[-–]\s*([A-Z]{2})\b/);
        if (localSlash && UFS.includes(localSlash[2])) {
          municipioEncontrado = localSlash[1].trim();
          ufEncontrada = localSlash[2];
        } else if (localDash && UFS.includes(localDash[2])) {
          municipioEncontrado = localDash[1].trim();
          ufEncontrada = localDash[2];
        } else {
          // Estratégia 2: procura UF isolada nas linhas
          for (const linha of linhas) {
            const ufM = linha.match(/\b([A-Z]{2})\b/);
            if (ufM && UFS.includes(ufM[1])) {
              ufEncontrada = ufM[1];
              break;
            }
          }
          // Estratégia 3: linha parecida com nome de cidade (Title Case, sem números)
          for (const linha of linhas) {
            if (linha.length < 3 || linha.length > 60) continue;
            if (/\d/.test(linha)) continue;
            if (/ativo|inativo|suspen|cancelad|irregular|arquitet|urbanist|profissional|empresa|ltda|me\b/i.test(linha)) continue;
            if (/^[A-Z]{2}$/.test(linha)) continue;
            if (/^[A-ZÁÉÍÓÚÂÊÎÔÛÀÃÕ]/.test(linha) && !/[;:()[\]{}]/.test(linha)) {
              municipioEncontrado = linha;
              break;
            }
          }
        }

        results.push({
          nome: linhas[0] || '',
          numeroRegistro: numMatch[0],
          situacao: linhas.find((l: string) =>
            /ativo|inativo|suspen|cancelad|irregular/i.test(l)
          ) || 'Não informado',
          titulo: linhas.find((l: string) => /arquitet|urbanist/i.test(l)) || null,
          especialidades: linhas.filter((l: string) => l.length > 3 && l.length < 80 && !/\d{4}/.test(l)).slice(2, 5),
          municipio: municipioEncontrado,
          uf: ufEncontrada || ufParam.toUpperCase(),
        });
      }

      return results;
    }, uf);

    // Se não achou via tabela, tenta via regex no bodyText
    if (registros.length === 0) {
      const UFS_ARR = ['AC','AL','AM','AP','BA','CE','DF','ES','GO','MA','MG','MS','MT','PA','PB','PE','PI','PR','RJ','RN','RO','RR','RS','SC','SE','SP','TO'];
      const numMatches = bodyText.matchAll(/([A-Z]-?\d{5,7}-?\d)/g);
      for (const m of numMatches) {
        const idx = bodyText.indexOf(m[0]);
        const context = bodyText.slice(Math.max(0, idx - 300), idx + 300);
        const situacaoM = context.match(/\b(ativo|inativo|suspenso|cancelado|irregular)\b/i);
        // Padrão "Cidade/UF" ou "Cidade - UF" no contexto
        const localSlash = context.match(/([A-ZÁÉÍÓÚÂÊÎÔÛÀÃÕA-Za-záéíóúâêîôûàãõ][^/\n]{2,40})\/([A-Z]{2})\b/);
        const localDash  = context.match(/([A-ZÁÉÍÓÚÂÊÎÔÛÀÃÕA-Za-záéíóúâêîôûàãõ][^–\-\n]{2,40})\s*[-–]\s*([A-Z]{2})\b/);
        let municipioCtx: string | null = null;
        let ufCtx = uf.toUpperCase();
        if (localSlash && UFS_ARR.includes(localSlash[2])) {
          municipioCtx = localSlash[1].trim();
          ufCtx = localSlash[2];
        } else if (localDash && UFS_ARR.includes(localDash[2])) {
          municipioCtx = localDash[1].trim();
          ufCtx = localDash[2];
        } else {
          // Fallback: procura UF isolada
          const ufM = context.match(/\b([A-Z]{2})\b/g)?.find(s => UFS_ARR.includes(s));
          if (ufM) ufCtx = ufM;
        }
        registros.push({
          nome,
          numeroRegistro: m[0],
          situacao: situacaoM ? situacaoM[1] : 'Não informado',
          titulo: null,
          especialidades: [],
          municipio: municipioCtx,
          uf: ufCtx,
        });
      }
    }

    if (registros.length === 0) {
      console.log(`[cau] "${nome}" (${uf}) → nenhum registro encontrado`);
      return null;
    }

    console.log(`[cau] "${nome}" (${uf}) → ${registros.length} resultado(s) encontrado(s)`);

    // Filtra pelo nome + município para garantir que é o registro correto
    const compativel = registros.find(r =>
      nomeCompativel(nome, r.nome) &&
      municipioCompativel(municipio || null, r.municipio),
    );

    if (compativel) {
      console.log(`[cau] "${nome}" → match confirmado: ${compativel.numeroRegistro} (${compativel.situacao})`);
      return compativel;
    }

    // Fallback: retorna o mais próximo pelo nome
    const maiorMatch = registros.sort((a, b) => {
      const scoreA = normalizar(a.nome).split(/\s+/).filter(p => normalizar(nome).includes(p)).length;
      const scoreB = normalizar(b.nome).split(/\s+/).filter(p => normalizar(nome).includes(p)).length;
      return scoreB - scoreA;
    })[0];

    if (nomeCompativel(nome, maiorMatch.nome)) {
      console.log(`[cau] "${nome}" → match por nome: ${maiorMatch.numeroRegistro} (${maiorMatch.situacao})`);
      return maiorMatch;
    }

    console.log(`[cau] "${nome}" → resultados encontrados mas nenhum compatível com nome+município`);
    return null;
  } catch (e) {
    console.warn(`[cau] "${nome}" → erro: ${(e as Error).message}`);
    // Invalida a página se ficou em estado ruim
    _cauPage = null;
    return null;
  }
  // ⚠️ NÃO fecha a página — é persistente, reutilizada na próxima busca
}

// ─── Salvar no banco ──────────────────────────────────────────

async function salvarCau(pessoaId: string, registro: CauRegistro): Promise<void> {
  await pool.query(`
    UPDATE pessoas SET
      cau_numero       = $2,
      cau_situacao     = $3,
      cau_uf           = $4,
      cau_especialidade = $5,
      cau_verificado_em = NOW(),
      atualizado_em    = NOW()
    WHERE id = $1
  `, [
    pessoaId,
    registro.numeroRegistro,
    registro.situacao,
    registro.uf?.slice(0, 2) || null,
    registro.especialidades.join(', ') || null,
  ]);
}

async function registrarTimelineCau(empresaId: string | null, pessoaNome: string, situacao: string): Promise<void> {
  if (!empresaId) return;
  await pool.query(`
    INSERT INTO timeline_eventos (entidade_tipo, entidade_id, tipo, subtipo, descricao, origem, data_evento)
    VALUES ('empresa', $1, 'enriquecimento', 'cau', $2, 'agente', NOW())
  `, [empresaId, `CAU verificado: ${pessoaNome} — ${situacao}`]);
}

// ─── Enriquecimento em lote ───────────────────────────────────

export async function iniciarEnriquecimentoCauLote(opcoes: {
  lote?: number;
  uf?: string;
  apenasNaoVerificados?: boolean;
} = {}): Promise<void> {
  if (progressoCau.rodando) throw new Error('Agente CAU já em andamento.');

  const {
    lote = 2,
    uf,
    apenasNaoVerificados = true,
  } = opcoes;

  // Busca arquitetos cadastrados (via tabela pessoas + relacionamentos)
  const whereVerificado = apenasNaoVerificados
    ? 'AND p.cau_verificado_em IS NULL'
    : '';
  const whereUF = uf ? `AND (p.cau_uf = '${uf.toUpperCase().slice(0, 2)}' OR e.uf = '${uf.toUpperCase().slice(0, 2)}')` : '';

  // Busca empresas do segmento arquitetura da Receita Federal
  // Essas já têm CNPJ e são a fonte mais confiável para o CAU-BR
  const { rows } = await pool.query<{
    empresa_id: string;
    nome: string;
    cnpj: string | null;
    razao_social: string | null;
    municipio: string | null;
    uf: string | null;
  }>(`
    SELECT
      e.id                                      AS empresa_id,
      COALESCE(e.nome_fantasia, e.razao_social) AS nome,
      e.cnpj,
      e.razao_social,
      e.municipio,
      e.uf
    FROM empresas e
    LEFT JOIN google_data gd ON gd.empresa_id = e.id
    WHERE e.deletado_em IS NULL
      AND e.situacao_cadastral = 'ATIVA'
      AND e.segmento = 'arquiteto'
      ${apenasNaoVerificados ? "AND (gd.agente_versao != 'cau-agent' OR gd.empresa_id IS NULL)" : ''}
      ${uf ? `AND e.uf = '${uf.toUpperCase().slice(0, 2)}'` : ''}
    ORDER BY e.criado_em ASC
  `);

  progressoCau.rodando = true;
  progressoCau.pararLote = false;
  progressoCau.total = rows.length;
  progressoCau.processados = 0;
  progressoCau.ok = 0;
  progressoCau.erros = 0;
  progressoCau.semRegistro = 0;
  progressoCau.iniciadoEm = new Date();

  console.log(`[cau] 🔍 ${rows.length} arquiteto(s) para verificar no CAU-BR`);

  const browser = await getBrowser();

  (async () => {
    try {
      const ctx = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        locale: 'pt-BR',
      });

      for (let i = 0; i < rows.length; i += lote) {
        if (progressoCau.pararLote) break;

        const batch = rows.slice(i, i + lote);
        for (const arq of batch) {
          if (progressoCau.pararLote) break;

          const ufBusca = arq.uf || 'SP';
          const cnpjLimpo = arq.cnpj ? arq.cnpj.replace(/\D/g, '') : null;
          try {
            // Usa CNPJ da empresa de arquitetura como termo de busca no modo "Empresa"
            const termoBusca = cnpjLimpo || arq.razao_social || arq.nome;
            console.log(`[cau] 🔎 Empresa ${cnpjLimpo ? 'CNPJ' : 'nome'}: "${termoBusca}" (${ufBusca})`);
            const registro = await buscarCau(ctx, termoBusca, ufBusca, arq.municipio);
            if (registro) {
              // Salva dados CAU na empresa diretamente (campos extras)
              await pool.query(`
                INSERT INTO google_data (empresa_id, coletado_em, agente_versao)
                VALUES ($1, NOW(), 'cau-agent')
                ON CONFLICT (empresa_id) DO UPDATE SET
                  coletado_em      = NOW(),
                  agente_versao    = 'cau-agent'
              `, [arq.empresa_id]);

              // Salva número e situação CAU + preenche endereço se faltando
              await pool.query(`
                UPDATE empresas SET
                  status_enriquecimento = 'completo',
                  municipio = CASE
                    WHEN (municipio IS NULL OR municipio = '') AND $2 IS NOT NULL
                      THEN $2
                    ELSE municipio
                  END,
                  uf = CASE
                    WHEN (uf IS NULL OR uf = '') AND $3 IS NOT NULL
                      THEN $3
                    ELSE uf
                  END,
                  atualizado_em = NOW()
                WHERE id = $1
              `, [arq.empresa_id, registro.municipio, registro.uf?.slice(0, 2) || null]);

              // Registra no campo de nota do google_data (reaproveitando como metadata)
              await pool.query(`
                UPDATE google_data SET
                  nome_mapa = $2,
                  coletado_em = NOW()
                WHERE empresa_id = $1
              `, [arq.empresa_id, `CAU: ${registro.numeroRegistro} (${registro.situacao})`]);

              const enderecoInfo = [registro.municipio, registro.uf].filter(Boolean).join('/');
              await registrarTimelineCau(arq.empresa_id, arq.nome, `${registro.numeroRegistro} — ${registro.situacao}${enderecoInfo ? ` | ${enderecoInfo}` : ''}`);
              progressoCau.ok++;
              console.log(`[cau] ✅ ${arq.nome} → ${registro.numeroRegistro} (${registro.situacao})${enderecoInfo ? ` | ${enderecoInfo}` : ''}`);
            } else {
              progressoCau.semRegistro++;
            }
            // Marca como verificado de qualquer forma
            await pool.query(`
              INSERT INTO google_data (empresa_id, coletado_em, agente_versao)
              VALUES ($1, NOW(), 'cau-agent')
              ON CONFLICT (empresa_id) DO UPDATE SET agente_versao = 'cau-agent', coletado_em = NOW()
            `, [arq.empresa_id]).catch(() => {});
          } catch (e) {
            progressoCau.erros++;
            console.warn(`[cau] ✗ ${arq.nome}: ${(e as Error).message}`);
          } finally {
            progressoCau.processados++;
          }
          await randomDelay(2000, 4000);
        }

        const pct = ((progressoCau.processados / progressoCau.total) * 100).toFixed(0);
        console.log(`[cau] ${pct}% — ${progressoCau.processados}/${progressoCau.total} | ✅${progressoCau.ok} ❌${progressoCau.erros} 🔍${progressoCau.semRegistro}`);

        if (i + lote < rows.length) await randomDelay(3000, 6000);
      }

      await ctx.close().catch(() => {});
    } catch (e) {
      console.error(`[cau] ❌ Erro fatal: ${(e as Error).message}`);
    } finally {
      progressoCau.rodando = false;
      logBus.emit('log', {
        nivel: 'info',
        msg: `[cau] Lote finalizado — ✅${progressoCau.ok} ok, ❌${progressoCau.erros} erros, 🔍${progressoCau.semRegistro} sem registro`,
      });
    }
  })();
}

export async function pararLoteCau(): Promise<void> {
  progressoCau.pararLote = true;
}
