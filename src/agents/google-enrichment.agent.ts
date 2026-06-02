/**
 * GABSTER ATLAS — Agente de Enriquecimento via Google
 *
 * Rotina por empresa:
 *  1. Busca '{nome} instagram' → salva @handle e seguidores
 *  2. Busca '{nome} {cidade}'  → salva nota, avaliações, site, telefone, endereço
 *
 * Regra: adiciona dados que faltam, NÃO substitui dados já existentes.
 *
 * Requer:
 *   npm install playwright
 *   npx playwright install chromium
 */

import { chromium as chromiumBase, type Browser, type BrowserContext, type Page } from 'playwright';
import { pool } from '../db/index.js';
import { logBus } from '../services/log-stream.service.js';

// Stealth: mascara fingerprint do Playwright para evitar detecção de bot
// Carregado dinamicamente para não quebrar se o pacote não estiver instalado
let _chromiumStealth: typeof chromiumBase | null = null;
async function getChromium(): Promise<typeof chromiumBase> {
  if (_chromiumStealth) return _chromiumStealth;
  try {
    const { chromium: pwExtra } = await import('playwright-extra');
    const { default: StealthPlugin } = await import('puppeteer-extra-plugin-stealth');
    (pwExtra as typeof chromiumBase & { use: (p: unknown) => void }).use(StealthPlugin());
    _chromiumStealth = pwExtra as unknown as typeof chromiumBase;
    console.log('[enriquecimento] ✅ Modo stealth ativo');
  } catch {
    // Fallback para playwright normal se o plugin não estiver instalado
    _chromiumStealth = chromiumBase;
    console.warn('[enriquecimento] ⚠️ playwright-extra não instalado — usando modo padrão');
  }
  return _chromiumStealth;
}

// ─── Tipos ────────────────────────────────────────────────────
export interface InstagramSnippet {
  handle: string | null;
  seguidores: number | null;
}

export interface GoogleMapsSnippet {
  nomeMapa: string | null;
  nota: number | null;
  totalAvaliacoes: number | null;
  siteMapa: string | null;
  telefoneMapa: string | null;
  enderecoMapa: string | null;
  // Instagram encontrado nos resultados da busca de negócio (fallback)
  instagramHandle?: string | null;
  instagramSeguidores?: number | null;
}

export interface EnrichmentResult {
  empresaId: string;
  instagram: InstagramSnippet;
  google: GoogleMapsSnippet;
  erros: string[];
}

// ─── Estado do agente ─────────────────────────────────────────
let _browser: Browser | null = null;

// Página persistente de busca — evita abrir/fechar aba a cada empresa
let _ggSearchPage: Page | null = null;
async function getGgSearchPage(ctx: BrowserContext): Promise<Page> {
  if (!_ggSearchPage || _ggSearchPage.isClosed()) {
    _ggSearchPage = await ctx.newPage();
    console.log('[enriquecimento] 🔍 Página de busca criada (persistente)');
  }
  return _ggSearchPage;
}

// Bloqueio de 24h quando Google retorna CAPTCHA persistente
let _googleBloqueadoAte = 0;
function ggGoogleEstaBloqueado(): boolean { return Date.now() < _googleBloqueadoAte; }
function ggBloquearGoogle(): void {
  _googleBloqueadoAte = Date.now() + 24 * 60 * 60 * 1000;
  const msg = '[enriquecimento] 🚫 Google bloqueado por CAPTCHA — buscas suspensas por 24h.';
  console.warn(msg);
  logBus.emit('log', { nivel: 'warn', msg });
}

// Aceita consent do Google e verifica CAPTCHA
async function prepararPaginaGoogle(page: Page, nome: string): Promise<boolean> {
  const url = page.url();
  // Consent screen
  if (url.includes('consent.google') || url.includes('accounts.google')) {
    await page.click(
      'button[aria-label*="Aceitar"], button[aria-label*="Accept"], ' +
      'button:has-text("Aceitar tudo"), button:has-text("Accept all")',
      { timeout: 5_000 },
    ).catch(() => {});
    await new Promise(r => setTimeout(r, 1500));
  }
  // CAPTCHA
  const finalUrl = page.url();
  const body = await page.evaluate(() => document.body?.innerText?.slice(0, 400) || '').catch(() => '');
  const bloqueado =
    finalUrl.includes('/sorry/') || finalUrl.includes('recaptcha') ||
    body.includes('unusual traffic') || body.includes('tráfego incomum') ||
    body.includes('sistemas automatizados') || body.includes('not a robot');
  if (bloqueado) {
    console.warn(`[enriquecimento] ⚠️ Google CAPTCHA para "${nome}"`);
    // Aguarda 5 min para resolução manual
    const inicio = Date.now();
    while (Date.now() - inicio < 5 * 60_000) {
      await new Promise(r => setTimeout(r, 3000));
      const u = page.url();
      const b = await page.evaluate(() => document.body?.innerText?.slice(0, 400) || '').catch(() => '');
      if (!u.includes('/sorry/') && !u.includes('recaptcha') &&
          !b.includes('unusual traffic') && !b.includes('tráfego incomum')) {
        console.log('[enriquecimento] ✅ CAPTCHA resolvido — continuando...');
        return true;
      }
    }
    ggBloquearGoogle();
    return false;
  }
  return true;
}

// Extrai URLs reais dos links do Google (remove redirects /url?q=...)
function extrairUrlReal(href: string): string {
  try {
    const parsed = new URL(href);
    if (parsed.pathname === '/url') return parsed.searchParams.get('q') || href;
    return href;
  } catch { return href; }
}

export interface RunRecord {
  iniciadoEm: Date;
  finalizadoEm: Date;
  total: number;
  ok: number;
  erros: number;
  parado: boolean;
}

export interface GgProcessedEntry {
  nome: string;
  ok: boolean;
  erro?: string;
  ts: Date;
}

export interface GgFailedEntry {
  id: string;
  nome: string;
  cidade: string;
  erro: string;
}

export interface AgentProgress {
  rodando: boolean;
  pararLote: boolean;
  total: number;
  processados: number;
  ok: number;
  erros: number;
  iniciadoEm: Date | null;
  historico: RunRecord[];
  ultimasEmpresas: GgProcessedEntry[];
  empresasComErro: GgFailedEntry[];
}

export const progresso: AgentProgress = {
  rodando: false,
  pararLote: false,
  total: 0,
  processados: 0,
  ok: 0,
  erros: 0,
  iniciadoEm: null,
  historico: [],
  ultimasEmpresas: [],
  empresasComErro: [],
};

// ─── Browser (singleton por processo) ─────────────────────────
async function getBrowser(): Promise<Browser> {
  if (!_browser || !_browser.isConnected()) {
    const chromium = await getChromium();
    _browser = await chromium.launch({
      headless: false,   // Visível — evita detecção de bot pelo Bing/Google
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-shm-usage',
        '--disable-features=IsolateOrigins,site-per-process',
        '--window-size=1280,900',
        '--start-maximized',
      ],
    });
  }
  return _browser;
}

/**
 * Detecta e aceita páginas de consentimento de cookies (Google, Bing, Microsoft).
 */
async function aceitarConsentimento(page: Page): Promise<void> {
  const body = await page.evaluate(() => document.body?.innerText?.slice(0, 300) || '');
  const url  = page.url();

  const isConsentPage =
    url.includes('consent.google') ||
    url.includes('accounts.google') ||
    body.includes('Aceitar tudo') ||
    body.includes('Aceitar') && body.includes('Rejeitar') ||
    body.includes('Accept all') ||
    body.includes('antes de continuar') ||
    body.includes('before you continue') ||
    body.includes('fornecedores terceirizados');

  if (!isConsentPage) return;

  console.log('[enriquecimento] 🍪 Consentimento detectado — aceitando...');

  const botoes = [
    // Bing / Microsoft
    '#bnp_btn_accept',
    'button#bnp_btn_accept',
    '[id="bnp_btn_accept"]',
    'button:has-text("Aceitar")',
    'button:has-text("Accept")',
    // Google
    'button:has-text("Aceitar tudo")',
    'button:has-text("Accept all")',
    '[aria-label="Aceitar tudo"]',
    'button.tHlp8d',
    'form[action*="save"] button',
  ];

  for (const seletor of botoes) {
    try {
      await page.click(seletor, { timeout: 2000 });
      await page.waitForLoadState('domcontentloaded', { timeout: 8000 });
      console.log('[enriquecimento] ✅ Consentimento aceito');
      return;
    } catch { continue; }
  }
  console.warn('[enriquecimento] ⚠️ Botão de consentimento não encontrado');
}

/**
 * Configura o contexto com cookies de consentimento para Google e Bing,
 * evitando que as páginas de consent apareçam durante o scraping.
 */
async function configurarCookiesConsentimento(ctx: BrowserContext): Promise<void> {
  const cookieBase = {
    path: '/',
    expires: Math.floor(Date.now() / 1000) + 86400 * 365,
    httpOnly: false,
    secure: true,
    sameSite: 'Lax' as const,
  };
  await ctx.addCookies([
    // Google consent
    { ...cookieBase, name: 'SOCS', value: 'CAISHAgBEhJnd3NfMjAyMzEyMTktMF9SQzEaAmJyIAEaBgiAkp6mBg', domain: '.google.com' },
    { ...cookieBase, name: 'SOCS', value: 'CAISHAgBEhJnd3NfMjAyMzEyMTktMF9SQzEaAmJyIAEaBgiAkp6mBg', domain: '.google.com.br' },
    { ...cookieBase, name: 'CONSENT', value: 'YES+cb.20240101-07-p0.pt-BR+FX+419', domain: '.google.com' },
    // Bing / Microsoft consent (MSCC = Microsoft Consent Cookie)
    { ...cookieBase, name: 'MSCC', value: 'cD0yMDI0MDEwMTAwMDAwMHxyZT1ici1CUnxhZT0yMDQwMDEwMTAwMDAwMA==', domain: '.bing.com' },
    { ...cookieBase, name: 'BingConsent', value: '{"Necessary":true,"Analytics":false,"Advertising":false}', domain: '.bing.com' },
    { ...cookieBase, name: '_EDGE_S', value: 'ui=pt-br', domain: '.bing.com' },
    { ...cookieBase, name: 'SRCHHPGUSR', value: 'SRCHLANG=pt-BR', domain: '.bing.com' },
  ]);
}

const SUFIXOS_JURIDICOS_GG = /\b(LTDA|LTDA\.?|L\.T\.D\.A\.?|ME|EPP|S\.?A\.?|SA|EIRELI|EI|SS|SLU|MICROEMPRESA|EMPRESA\s+INDIVIDUAL|INDUSTRIA|INDUSTRIAL|INDUSTRIAS|COMERCIO|COMERCIAL|SERVICOS|SERVICO|SOLUCOES|PRODUTOS|ARTEFATOS|FABRICACAO|FABRICACOES|DECORACOES|DECORACAO|ESQUADRIAS|MADEIRAS|MADEREIRA|BENEFICIAMENTO|IMPORTACAO|EXPORTACAO|REPRESENTACAO|DISTRIBUIDORA|PARTICIPACOES|EMPREENDIMENTOS|CONSTRUTORA|ENGENHARIA)\b\.?/gi;

/**
 * Remove sufixos jurídicos e termos genéricos da razão social.
 * Ex: "MARCENARIA SILVA INDUSTRIA E COMERCIO LTDA ME" → "MARCENARIA SILVA"
 */
function limparNomeParaBusca(nome: string): string {
  let limpo = nome
    .normalize('NFD').replace(/[̀-ͯ]/g, '')      // remove acentos
    .replace(SUFIXOS_JURIDICOS_GG, ' ')
    .replace(/\bE\s+(?:COMERCIO|INDUSTRIA|SERVICOS)\b/gi, ' ')  // "e Comércio", "e Indústria"
    .replace(/[-_&]/g, ' ')
    .replace(/[.,;:!@#$%*()[\]{}'"]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (limpo.length < 3) limpo = nome.normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  return limpo.slice(0, 50).trim();
}

export async function fecharBrowser(): Promise<void> {
  _ggSearchPage = null;
  if (_browser) {
    await _browser.close().catch(() => {});
    _browser = null;
  }
}

// ─── Helpers ──────────────────────────────────────────────────
function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function randomDelay(min = 2000, max = 4500): Promise<void> {
  return delay(min + Math.random() * (max - min));
}

/** Converte números em vários formatos para inteiro:
 *  BR: "1.234" / "1.234.567" / "4,8" / "45 mil" / "10,5K"
 *  US: "1,862" (vírgula como separador de milhar, comum em snippets do DDG/Instagram em inglês)
 *  Heurística: vírgula seguida de exatamente 3 dígitos = milhar (US); caso contrário = decimal (BR)
 */
function parseBrNumber(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  const hasMil = s.includes('mil');
  const hasK   = /\dk/.test(s) || s.endsWith('k');
  const factor = hasMil || hasK ? 1000 : 1;

  // Remove tudo que não é dígito, vírgula ou ponto
  let digits = s.replace(/[^\d.,]/g, '');

  if (/,\d{3}(?:[,.]|$)/.test(digits)) {
    // Formato US: vírgula como milhar — "1,862" ou "1,234,567"
    digits = digits.replace(/,/g, '');
  } else {
    // Formato BR: ponto como milhar, vírgula como decimal — "1.234" / "4,8"
    digits = digits.replace(/\./g, '').replace(',', '.');
  }

  const n = parseFloat(digits);
  return isNaN(n) ? null : Math.round(n * factor);
}

/** Valida se o handle do Instagram é legítimo (não URL params, não garbage) */
function isHandleValido(handle: string): boolean {
  if (!handle) return false;
  if (handle.startsWith('&') || handle.startsWith('?') || handle.startsWith('#')) return false;
  if (!/^[a-zA-Z0-9._]{2,30}$/.test(handle)) return false;
  // Evita handles que são claramente parâmetros de URL
  if (['hl', 'sl', 'tl', 'gl', 'ref', 'src', 'utm'].includes(handle.toLowerCase())) return false;
  return true;
}

/** Valida se a string parece um telefone real (não um CNPJ) */
function isTelefoneValido(tel: string): boolean {
  // Remove tudo que não é dígito para contar
  const digits = tel.replace(/\D/g, '');
  // CNPJ tem 14 dígitos, telefone BR tem 10 ou 11
  if (digits.length < 8 || digits.length > 13) return false;
  // Sequência pura de 11+ dígitos sem pontuação = provável CNPJ
  if (/^\d{11,}$/.test(tel.trim())) return false;
  return true;
}

// Domínios que não são sites das empresas — agregadores, marketplaces, diretórios, etc.
const SITE_BLACKLIST = [
  // Dados empresariais / CNPJ
  'reclameaqui.com.br', 'econodata.com.br', 'serasaexperian.com.br',
  'empresas.serasaexperian', 'cnpj.biz', 'cnpj.info', 'cnpja.com',
  'consultasocio.com', 'jusbrasil.com.br', 'escavador.com',
  'tudosobreemp', 'receita.fazenda.gov', 'servicos.receita',
  'queroficha.com', 'neoway.com', 'speedio.com',
  // Profissionais / empregos
  'glassdoor.com', 'linkedin.com', 'getninjas.com.br', 'vagas.com',
  'trampos.co', 'catho.com.br', 'infojobs.com.br',
  // Guias / diretórios de marcenarias
  'marcenarias.net.br', 'guiamais.com.br', 'telelistas.net',
  'listasabertas.com', 'infobel.com', 'empresaqui.com.br', 'apontador.com.br',
  // Viagem / delivery / avaliação
  'tripadvisor.com', 'booking.com', 'ifood.com.br', 'rappi.com',
  'dicio.com.br', 'michelin.com', 'foursquare.com', 'yelp.com',
  // Marketplaces e e-commerce
  'mercadolivre.com.br', 'shopee.com.br', 'americanas.com.br',
  'olx.com.br', 'enjoei.com.br',
  // Enciclopédia / referência
  'wikipedia.org',
  // Infoprodutos
  'hotmart.com', 'kiwify.com', 'eduzz.com',
  // SEO / prospecção
  'ramper.com',
];

function isSiteValido(url: string): boolean {
  try {
    const { hostname, hash, pathname } = new URL(url);
    // Rejeita links de texto fragmentado (artigos do Google com #:~:text=)
    if (hash.startsWith('#:~:text=')) return false;

    const segments = pathname.split('/').filter(Boolean);

    // Rejeita 3+ segmentos (artigos, notícias, diretórios aninhados)
    if (segments.length >= 3) return false;

    // Rejeita slugs de diretório: qualquer segmento com 4+ hífens
    // Ex: /cidade/marcenarias-em-balneario-camboriu-sc  →  segmento tem 5 hífens → rejeita
    const hasSlugSegment = segments.some(seg => (seg.match(/-/g) || []).length >= 4);
    if (hasSlugSegment) return false;

    // Rejeita path longo com hífens (slug de blog/notícia)
    if (pathname.length > 60 && pathname.includes('-')) return false;

    // Rejeita extensões de artigos
    if (/\.(html?|php|aspx?)$/.test(pathname) && pathname.includes('-')) return false;

    return !SITE_BLACKLIST.some(bl => hostname.includes(bl));
  } catch {
    return false;
  }
}

// Textos de UI do Google que podem aparecer em h3 e não são nomes de empresas
const NOME_MAPA_BLACKLIST = new Set([
  'mais lugares', 'ver mais', 'mostrar mais', 'mais resultados',
  'mais opções', 'ver todos', 'show more', 'more places',
  'resultados da pesquisa', 'resultados da web', 'resultados locais',
  'anúncios', 'patrocinado', 'sponsored', 'mapa', 'map',
  'pesquisa', 'search', 'notícias', 'images', 'imagens',
  'vídeos', 'videos', 'shopping', 'livros', 'books',
]);

// ─── Busca 1: Instagram ───────────────────────────────────────
export async function buscarInstagram(
  ctx: BrowserContext,
  nome: string,
): Promise<InstagramSnippet> {
  const result: InstagramSnippet = { handle: null, seguidores: null };

  if (ggGoogleEstaBloqueado()) {
    console.log(`[instagram] ⏸ Google bloqueado — pulando "${nome}"`);
    return result;
  }

  // Página persistente — sem abrir/fechar aba a cada busca
  const page = await getGgSearchPage(ctx);

  try {
    const nomeLimpo = limparNomeParaBusca(nome);
    const q = encodeURIComponent(`"${nomeLimpo}" site:instagram.com`);
    await page.goto(`https://www.google.com/search?q=${q}&hl=pt-BR&gl=br&num=10`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    await randomDelay(1500, 3000);

    if (!await prepararPaginaGoogle(page, nome)) return result;

    const bodyText: string = await page.evaluate(() => document.body.innerText);
    console.log(`[instagram] "${nome}" → corpo (1500 chars): ${bodyText.slice(0, 1500).replace(/\n/g, ' ')}`);

    // ── Handle: hrefs + texto ──────────────────────────────────
    const igLinks: string[] = [];

    const rawHrefs: string[] = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a[href]'))
        .map(a => (a as HTMLAnchorElement).href)
        .filter(h => h.includes('instagram'))
    );
    for (const href of rawHrefs) {
      const real = extrairUrlReal(decodeURIComponent(href));
      const m = real.match(/instagram\.com\/([a-zA-Z0-9._]{2,30})\/?/i);
      if (m) igLinks.push(`https://www.instagram.com/${m[1]}/`);
    }

    // Texto visível — URLs e @handles
    const urlPattern = /instagram\.com\/([a-zA-Z0-9._]{2,30})\/?/gi;
    let urlMatch: RegExpExecArray | null;
    while ((urlMatch = urlPattern.exec(bodyText)) !== null) {
      igLinks.push(`https://www.instagram.com/${urlMatch[1]}/`);
    }
    const atPattern = /@([a-zA-Z0-9._]{2,30})/g;
    let atMatch: RegExpExecArray | null;
    while ((atMatch = atPattern.exec(bodyText)) !== null) {
      igLinks.push(`https://www.instagram.com/${atMatch[1]}/`);
    }

    console.log(`[instagram] "${nome}" → handles encontrados: ${igLinks.length} → ${JSON.stringify(igLinks.slice(0, 5))}`);

    const skipSegments = new Set([
      'p', 'reel', 'reels', 'stories', 'explore', 'tv',
      'accounts', 'hashtag', 'about', 'directory',
    ]);

    for (const link of igLinks) {
      const m = link.match(/instagram\.com\/([^/?#]+)/);
      if (m && m[1]) {
        const handle = m[1].toLowerCase().replace(/\/$/, '');
        if (!skipSegments.has(handle) && isHandleValido(handle)) {
          result.handle = handle;
          break;
        }
      }
    }

    // ── Seguidores ────────────────────────────────────────────
    const segPatterns = [
      /(\d[\d.,]*(?:\s?mil|\s?k)?)\s*seguidores/gi,
      /(\d[\d.,]*(?:\s?mil|\s?k)?)\s*followers/gi,
    ];
    for (const pat of segPatterns) {
      const m = bodyText.match(pat);
      if (m) {
        // Extrai só a parte numérica
        const numMatch = m[0].match(/^([\d.,]+(?:\s?mil|\s?k)?)/i);
        if (numMatch) {
          const n = parseBrNumber(numMatch[1]);
          // Seguidores suspeitos: 1, 2, 3 sozinhos são provavelmente falsos positivos
          // de strings como "1 seguidores" que vêm de cards de busca de outras páginas
          if (n && n >= 10) { result.seguidores = n; break; }
        }
      }
    }
  } catch (e) {
    // falha silenciosa — retorna parcial
    _ggSearchPage = null; // invalida se ficou em estado ruim
  }
  // ⚠️ NÃO fecha a página — persistente, reutilizada na próxima empresa

  return result;
}

/**
 * Fallback: busca no Google Search quando Maps não retorna dados.
 * Extrai nota, avaliações, telefone e endereço dos snippets do painel de conhecimento.
 */
async function buscarGoogleSearch(
  ctx: BrowserContext,
  nome: string,
  cidade: string,
): Promise<GoogleMapsSnippet> {
  const result: GoogleMapsSnippet = {
    nomeMapa: null, nota: null, totalAvaliacoes: null,
    siteMapa: null, telefoneMapa: null, enderecoMapa: null,
  };

  if (ggGoogleEstaBloqueado()) return result;

  const page = await getGgSearchPage(ctx);
  const nomeLimpo = limparNomeParaBusca(nome);
  const q = encodeURIComponent([nomeLimpo, cidade?.trim(), 'marcenaria'].filter(Boolean).join(' '));

  try {
    await page.goto(`https://www.google.com/search?q=${q}&hl=pt-BR&gl=br`, {
      waitUntil: 'domcontentloaded', timeout: 20_000,
    });
    await randomDelay(2000, 3500);

    if (!await prepararPaginaGoogle(page, nome)) return result;

    const bodyText: string = await page.evaluate(() => document.body.innerText);
    console.log(`[google-search-fb] "${nome}" → corpo (1000 chars): ${bodyText.slice(0, 1000).replace(/\n/g, ' ')}`);

    // Nota + avaliações (painel de conhecimento do Google)
    const ratingPats = [
      /(\d[,.]?\d)\s*[·(•★]\s*(\d[\d.,]+)\s*avalia/gi,
      /(\d[,.]?\d)\s*\((\d[\d.,]+)\s*avalia/gi,
    ];
    for (const pat of ratingPats) {
      pat.lastIndex = 0;
      const m = pat.exec(bodyText);
      if (m) {
        const n = parseFloat(m[1].replace(',', '.'));
        if (!isNaN(n) && n >= 1 && n <= 5) {
          result.nota = n;
          const av = parseBrNumber(m[2]);
          if (av && av > 0) result.totalAvaliacoes = av;
          break;
        }
      }
    }

    // Telefone
    const telPats = [/(\(\d{2}\)\s?\d{4,5}[-\s]\d{4})/, /(\+55\s?\d{2}\s?\d{4,5}[-\s]\d{4})/];
    for (const pat of telPats) {
      const m = bodyText.match(pat);
      if (m && isTelefoneValido(m[1])) { result.telefoneMapa = m[1].trim(); break; }
    }

    // Endereço
    const endM = bodyText.match(/((?:Rua|Av\.|Avenida|R\.|Alameda|Estrada|Travessa)\s[^\n·•(]{10,120})/i);
    if (endM) result.enderecoMapa = endM[1].replace(/\s{2,}/g, ' ').trim();

  } catch (e) {
    console.warn(`[google-search-fb] "${nome}" → erro: ${(e as Error).message}`);
    _ggSearchPage = null;
  }
  return result;
}

/**
 * Verifica se a cidade/UF retornada pelo Maps bate com o cadastro da RF.
 * Tolerante a variações de acentuação e siglas (ex: "SP" bate com "São Paulo").
 */
function cidadeCompativel(enderecoMaps: string | null, cidadeRF: string | null, ufRF: string | null): boolean {
  if (!enderecoMaps) return false;
  if (!cidadeRF && !ufRF) return true; // sem dado da RF → aceita qualquer resultado

  const norm = (s: string) =>
    s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

  const endNorm = norm(enderecoMaps);

  // Verifica UF (ex: "SP", "SC", "MG")
  if (ufRF && endNorm.includes(norm(ufRF))) return true;

  // Verifica cidade — aceita se ao menos a primeira palavra bater (ex: "São Paulo" → "sao")
  if (cidadeRF) {
    const cidNorm = norm(cidadeRF);
    if (endNorm.includes(cidNorm)) return true;
    // Verifica primeira palavra significativa da cidade (> 3 chars)
    const palavras = cidNorm.split(/\s+/).filter(p => p.length > 3);
    if (palavras.some(p => endNorm.includes(p))) return true;
  }

  return false;
}

// ─── Busca 2: Google Maps / painel de conhecimento ────────────
export async function buscarGoogleMaps(
  ctx: BrowserContext,
  nome: string,
  cidade: string,
  uf?: string | null,
): Promise<GoogleMapsSnippet> {
  const result: GoogleMapsSnippet = {
    nomeMapa: null,
    nota: null,
    totalAvaliacoes: null,
    siteMapa: null,
    telefoneMapa: null,
    enderecoMapa: null,
  };

  if (ggGoogleEstaBloqueado()) {
    console.log(`[google] ⏸ Google bloqueado — pulando "${nome}"`);
    return result;
  }

  // Página persistente — sem abrir/fechar aba a cada busca
  const page = await getGgSearchPage(ctx);

  try {
    const cidadeTrim = cidade?.trim() || '';
    const nomeLimpo = limparNomeParaBusca(nome);
    // Adiciona segmento apenas se o nome não tiver já palavra do setor
    const temSetor = /marcenaria|moveis|móveis|planejados|carpintaria/i.test(nomeLimpo);
    const queryParts = [nomeLimpo, cidadeTrim, temSetor ? '' : 'marcenaria'].filter(Boolean);
    const q = encodeURIComponent(queryParts.join(' ').trim());

    // ── Google Maps diretamente — sem resumos do Gemini ──────────
    const mapsUrl = `https://www.google.com/maps/search/${q}?hl=pt-BR`;
    console.log(`[google-maps] "${nome}" → navegando: ${mapsUrl}`);

    await page.goto(mapsUrl, { waitUntil: 'networkidle', timeout: 30_000 }).catch(async () => {
      // Se networkidle travar, tenta com domcontentloaded
      await page.goto(mapsUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    });
    await randomDelay(3000, 5000);

    if (!await prepararPaginaGoogle(page, nome)) return result;

    console.log(`[google-maps] "${nome}" → URL atual: ${page.url()}`);

    // Aguarda qualquer elemento de resultado do Maps aparecer
    // Usa múltiplos seletores e tempo generoso para JS renderizar
    const seletoresLista = [
      '[role="feed"]',        // lista principal de resultados
      '.hfpxzc',              // item de resultado clicável
      '.Nv2PK',               // container de resultado
      '[data-result-index]',  // resultado com índice
      'a[href*="/maps/place/"]', // link direto para local
    ].join(', ');

    await page.waitForSelector(seletoresLista, { timeout: 12_000 }).catch(() => {
      console.warn(`[google-maps] "${nome}" → lista não carregou — tentando extrair da página atual`);
    });
    await randomDelay(1500, 2500);

    // Tenta clicar no primeiro resultado para abrir o painel de detalhes
    const primeiroResultado = await page.$(
      '.hfpxzc, .Nv2PK a[href*="maps/place"], a[href*="/maps/place/"], [role="feed"] > div:first-child a',
    ).catch(() => null);

    if (primeiroResultado) {
      console.log(`[google-maps] "${nome}" → clicando no primeiro resultado`);
      await primeiroResultado.click().catch(() => {});
      await randomDelay(3000, 5000);
      // Aguarda o painel de detalhes com h1 (nome do local)
      await page.waitForSelector('h1', { timeout: 8_000 }).catch(() => {});
    } else {
      console.warn(`[google-maps] "${nome}" → nenhum resultado clicável encontrado`);
    }

    // ── Extrai dados ──────────────────────────────────────────────
    const bodyText: string = await page.evaluate(() => document.body.innerText);
    console.log(`[google-maps] "${nome}" → corpo (1500 chars): ${bodyText.slice(0, 1500).replace(/\n/g, ' ')}`);

    // Nome do estabelecimento (h1 do Maps)
    const nomeMapaEl = await page.$('h1');
    if (nomeMapaEl) {
      result.nomeMapa = (await nomeMapaEl.innerText().catch(() => '')).trim() || null;
    }

    // ── Nota + Avaliações ─────────────────────────────────────────
    // Google Maps exibe: "4,8 ★ 123 avaliações" ou aria-label com o valor
    const notaAriaMatch = await page.evaluate(() => {
      // Tenta aria-label em elemento de estrelas
      const starEl = document.querySelector('[aria-label*="estrelas"], [aria-label*="stars"], [aria-label*="avaliações"]');
      return starEl?.getAttribute('aria-label') || '';
    }).catch(() => '');

    const notaFromAria = notaAriaMatch.match(/(\d[,.]\d)/);
    if (notaFromAria) {
      const n = parseFloat(notaFromAria[1].replace(',', '.'));
      if (!isNaN(n) && n >= 1 && n <= 5) result.nota = n;
    }

    const avalFromAria = notaAriaMatch.match(/(\d[\d.,]*)\s*avalia/i);
    if (avalFromAria) result.totalAvaliacoes = parseBrNumber(avalFromAria[1]);

    // Fallback: regex no corpo do texto
    if (!result.nota) {
      const ratingPatterns = [
        /(\d[,.]?\d)\s*[★✩⭐]\s*[\(·]?\s*(\d[\d.,]+)\s*avalia/gi,
        /(\d[,.]?\d)\s*\((\d[\d.,]+)\s*avalia/gi,
        /(\d[,.]?\d)\s*[·•]\s*(\d[\d.,]+)\s*avalia/gi,
      ];
      for (const pat of ratingPatterns) {
        pat.lastIndex = 0;
        const m = pat.exec(bodyText);
        if (m) {
          const n = parseFloat(m[1].replace(',', '.'));
          if (!isNaN(n) && n >= 1 && n <= 5) {
            result.nota = n;
            if (!result.totalAvaliacoes) {
              const av = parseBrNumber(m[2]);
              if (av && av > 0) result.totalAvaliacoes = av;
            }
            break;
          }
        }
      }
    }

    // ── Site — botão "Site" do painel do Maps ─────────────────────
    const skipDomains = [
      'google.', 'instagram.', 'facebook.', 'youtube.',
      'whatsapp.', 'twitter.', 'tiktok.', 'pinterest.',
      'ifood.', 'tripadvisor.', 'yelp.', 'linkedin.',
    ];

    // Google Maps tem botões de ação com data-item-id="authority" para o site
    const siteBtn = await page.$('[data-item-id="authority"], a[data-item-id*="url"]').catch(() => null);
    if (siteBtn) {
      const siteHref = await siteBtn.getAttribute('href').catch(() => '');
      if (siteHref && siteHref.startsWith('http')) {
        const real = extrairUrlReal(siteHref);
        try {
          const { hostname } = new URL(real);
          if (!skipDomains.some(d => hostname.includes(d)) && isSiteValido(real)) {
            result.siteMapa = real.split('?')[0].replace(/\/$/, '');
          }
        } catch { /* ignora */ }
      }
    }

    // Fallback: qualquer link externo no painel
    if (!result.siteMapa) {
      const hrefs: string[] = await page.evaluate((skip: string[]) =>
        Array.from(document.querySelectorAll('a[href]'))
          .map(a => (a as HTMLAnchorElement).href)
          .filter(h => h.startsWith('http') && !skip.some(d => h.includes(d)) && !h.includes('/maps/')),
        skipDomains,
      ).catch(() => [] as string[]);

      for (const href of hrefs) {
        try {
          const real = extrairUrlReal(href);
          const { hostname } = new URL(real);
          if (!skipDomains.some(d => hostname.includes(d)) && isSiteValido(real)) {
            result.siteMapa = real.split('?')[0].replace(/\/$/, '');
            break;
          }
        } catch { continue; }
      }
    }

    // ── Telefone — botão do Maps ou regex ────────────────────
    const telBtn = await page.$('[data-item-id*="phone"], button[aria-label*="telefone"]').catch(() => null);
    if (telBtn) {
      const telTxt = await telBtn.innerText().catch(() => '');
      const telM2 = telTxt.match(/(\(?\d{2}\)?\s?\d{4,5}[-\s]?\d{4})/);
      if (telM2 && isTelefoneValido(telM2[1])) result.telefoneMapa = telM2[1].trim();
    }
    if (!result.telefoneMapa) {
      const telPatterns = [
        /(\(\d{2}\)\s?\d{4,5}[-\s]\d{4})/,
        /(\+55\s?\d{2}\s?\d{4,5}[-\s]\d{4})/,
        /(\d{2}\s\d{4,5}[-\s]\d{4})/,
        /(\d{2}\s\d{5}\s\d{4})/,
      ];
      for (const pat of telPatterns) {
        const m = bodyText.match(pat);
        if (m && isTelefoneValido(m[1])) { result.telefoneMapa = m[1].trim(); break; }
      }
    }

    // ── Endereço — botão do Maps ou regex ─────────────────────
    const endBtn = await page.$('[data-item-id="address"], button[aria-label*="ndere"]').catch(() => null);
    if (endBtn) {
      const endTxt = await endBtn.innerText().catch(() => '');
      if (endTxt.length > 10) result.enderecoMapa = endTxt.replace(/\s{2,}/g, ' ').trim();
    }
    if (!result.enderecoMapa) {
      const endPattern = /((?:Rua|Av\.|Avenida|R\.|Al\.|Alameda|Estrada|Rodovia|Travessa|Pra\u00e7a|Largo)\s[^\u00b7\u2022\n(]{10,160})/i;
      const endM = bodyText.match(endPattern);
      if (endM) {
        result.enderecoMapa = endM[1].replace(/["\u201c\u201d]+/g, '').replace(/\s{2,}/g, ' ').trim().replace(/[,\s]+$/, '');
      }
    }

    // ── Validação de cidade ────────────────────────────────────
    // Se o endereço retornado pelo Maps não bater com a cidade/UF do cadastro
    // da Receita Federal, descartamos TODOS os dados para evitar salvar
    // informações de uma empresa homônima em outra cidade.
    if (result.enderecoMapa && !cidadeCompativel(result.enderecoMapa, cidade, uf ?? null)) {
      console.warn(
        `[google-maps] "${nome}" → endereço "${result.enderecoMapa}" incompatível com ` +
        `"${cidade}/${uf}" — descartando resultado Maps`,
      );
      return {
        nomeMapa: null, nota: null, totalAvaliacoes: null,
        siteMapa: null, telefoneMapa: null, enderecoMapa: null,
      };
    }

    // ── Instagram: extrai handle e seguidores dos snippets de resultado ──
    // Ex: "DECORA marcenaria (@decoramarcenaria_bc) - Instagram"
    //     "www.instagram.com/decoramarcenaria_bc/"
    //     "1,862 Followers, 204 Following..."
    const igUrlPattern = /instagram\.com\/([a-zA-Z0-9._]{2,30})\/?/gi;
    const igSkipSegments = new Set([
      'p', 'reel', 'reels', 'stories', 'explore', 'tv',
      'accounts', 'hashtag', 'about', 'directory',
    ]);
    let igMatch: RegExpExecArray | null;
    while ((igMatch = igUrlPattern.exec(bodyText)) !== null) {
      const handle = igMatch[1].toLowerCase();
      if (!igSkipSegments.has(handle) && isHandleValido(handle)) {
        result.instagramHandle = handle;
        break;
      }
    }

    // Seguidores em inglês (DDG/Google snippets às vezes em inglês)
    if (!result.instagramSeguidores) {
      const segEngPat = /(\d[\d.,]*(?:\s?mil|\s?k)?)\s*(?:seguidores|followers)/gi;
      const segM = segEngPat.exec(bodyText);
      if (segM) {
        const numMatch = segM[0].match(/^([\d.,]+(?:\s?mil|\s?k)?)/i);
        if (numMatch) {
          const n = parseBrNumber(numMatch[1]);
          if (n && n >= 10) result.instagramSeguidores = n;
        }
      }
    }

    // ── Nome: título do primeiro resultado relevante no DDG HTML ─
    const resultTitles: string[] = await page.$$eval('.result__a', els =>
      els.slice(0, 10).map(el => el.textContent?.trim() || ''),
    );
    // Prefere título de Instagram/Facebook que geralmente tem o nome real do negócio
    const igTitleMatch = resultTitles.find(t =>
      (t.includes('Instagram') || t.includes('Facebook')) &&
      t.length > 5 && t.length < 120
    );
    if (igTitleMatch) {
      // "DECORA marcenaria (@decoramarcenaria_bc) - Instagram" → "DECORA marcenaria"
      const cleaned = igTitleMatch
        .replace(/\s*\(@[^)]+\)/g, '')    // remove (@handle)
        .replace(/\s*[-|]\s*(Instagram|Facebook|WhatsApp).*$/i, '')
        .trim();
      if (cleaned.length > 2) result.nomeMapa = cleaned;
    }
    if (!result.nomeMapa) {
      const nomeValido = resultTitles.find(t =>
        t.length > 2 && t.length < 100 &&
        !NOME_MAPA_BLACKLIST.has(t.toLowerCase()),
      );
      if (nomeValido) result.nomeMapa = nomeValido;
    }

  } catch (e) {
    // falha silenciosa
    _ggSearchPage = null; // invalida se ficou em estado ruim
  }
  // ⚠️ NÃO fecha a página — persistente, reutilizada na próxima empresa

  return result;
}

// ─── Helpers de acumulação ────────────────────────────────────
/**
 * Acumula um novo valor em um campo de texto, separando por " | ".
 * - Se o campo está vazio, simplesmente salva o novo valor.
 * - Se o novo valor já está contido no campo, não duplica.
 * - Se é realmente novo, concatena: "valor1 | valor2".
 */
function acumularTexto(existente: string | null, novo: string | null): string | null {
  if (!novo) return existente;
  if (!existente) return novo;
  // Já contém o valor (normaliza espaços para comparar)
  const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  const partes = existente.split(' | ');
  if (partes.some(p => norm(p) === norm(novo))) return existente;
  return `${existente} | ${novo}`;
}

// ─── Salvar no banco ──────────────────────────────────────────

async function salvarInstagram(
  empresaId: string,
  data: InstagramSnippet,
): Promise<void> {
  if (!data.handle && data.seguidores == null) return;

  await pool.query(`
    INSERT INTO presenca_digital (empresa_id, instagram_handle, ig_seguidores, coletado_em, agente_versao)
    VALUES ($1, $2, $3, NOW(), 'google-search-v1')
    ON CONFLICT (empresa_id) DO UPDATE SET
      -- Handle: COALESCE (único por empresa, não faz sentido acumular @handles)
      instagram_handle = COALESCE(presenca_digital.instagram_handle, EXCLUDED.instagram_handle),
      -- Seguidores: sempre atualiza para ter o número mais recente
      ig_seguidores    = COALESCE(EXCLUDED.ig_seguidores, presenca_digital.ig_seguidores),
      coletado_em      = NOW()
  `, [empresaId, data.handle, data.seguidores]);
}

async function salvarGoogle(
  empresaId: string,
  data: GoogleMapsSnippet,
): Promise<void> {
  // Sempre cria/atualiza um registro — mesmo sem dados úteis.
  // Isso garante que a empresa não seja re-processada indefinidamente
  // e que o agente_versao fique registrado como evidência de tentativa.

  // Busca valores já existentes para poder acumular
  const { rows } = await pool.query(
    `SELECT telefone_mapa, site_mapa, endereco_mapa, nome_mapa, nota, total_avaliacoes
     FROM google_data WHERE empresa_id = $1`,
    [empresaId],
  );

  const atual = rows[0] ?? null;

  // Campos acumuláveis: telefone e site podem ter múltiplos valores
  const telefoneFinal  = acumularTexto(atual?.telefone_mapa  ?? null, data.telefoneMapa);
  const siteFinal      = acumularTexto(atual?.site_mapa      ?? null, data.siteMapa);
  // Endereço: acumula se for diferente (pode ter logradouro parcial do CNPJ vs endereço completo do Google)
  const enderecoFinal  = acumularTexto(atual?.endereco_mapa  ?? null, data.enderecoMapa);

  // Campos únicos: nota e avaliações são atualizados sempre (dado mais recente é melhor)
  // Nome do mapa: COALESCE (mantém o primeiro encontrado)
  const notaFinal      = data.nota             ?? atual?.nota             ?? null;
  const avalFinal      = data.totalAvaliacoes  ?? atual?.total_avaliacoes ?? null;
  const nomeFinal      = atual?.nome_mapa      ?? data.nomeMapa           ?? null;

  if (atual) {
    await pool.query(`
      UPDATE google_data SET
        nome_mapa        = $2,
        nota             = $3,
        total_avaliacoes = $4,
        site_mapa        = $5,
        telefone_mapa    = $6,
        endereco_mapa    = $7,
        coletado_em      = NOW()
      WHERE empresa_id = $1
    `, [empresaId, nomeFinal, notaFinal, avalFinal, siteFinal, telefoneFinal, enderecoFinal]);
  } else {
    await pool.query(`
      INSERT INTO google_data
        (empresa_id, nome_mapa, nota, total_avaliacoes, site_mapa, telefone_mapa, endereco_mapa, coletado_em, agente_versao)
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), 'google-search-v1')
    `, [
      empresaId,
      data.nomeMapa,
      data.nota,
      data.totalAvaliacoes,
      data.siteMapa,
      data.telefoneMapa,
      data.enderecoMapa,
    ]);
  }

  // Também tenta preencher o telefone principal da empresa se ainda estiver vazio
  if (data.telefoneMapa) {
    await pool.query(`
      UPDATE empresas
      SET telefone = CASE
        WHEN telefone IS NULL OR telefone = '' OR telefone = '—'
          THEN $2
        WHEN telefone NOT LIKE '%' || $2 || '%'
          THEN telefone || ' | ' || $2
        ELSE telefone
      END,
      atualizado_em = NOW()
      WHERE id = $1
    `, [empresaId, data.telefoneMapa]);
  }

  // Mesmo para site: preenche presenca_digital.site_url se vazio
  if (data.siteMapa) {
    await pool.query(`
      INSERT INTO presenca_digital (empresa_id, site_possui, site_url, coletado_em, agente_versao)
      VALUES ($1, true, $2, NOW(), 'google-search-v1')
      ON CONFLICT (empresa_id) DO UPDATE SET
        site_possui = true,
        site_url    = COALESCE(presenca_digital.site_url, EXCLUDED.site_url),
        coletado_em = NOW()
    `, [empresaId, data.siteMapa]);
  }
}

async function registrarTimeline(
  empresaId: string,
  descricao: string,
): Promise<void> {
  // Tabela usa entidade_tipo + entidade_id (não empresa_id)
  await pool.query(`
    INSERT INTO timeline_eventos (entidade_tipo, entidade_id, tipo, subtipo, descricao, origem, data_evento)
    VALUES ('empresa', $1, 'enriquecimento', 'google_search', $2, 'agente', NOW())
  `, [empresaId, descricao]);
}

async function atualizarStatusEnriquecimento(empresaId: string): Promise<void> {
  await pool.query(`
    UPDATE empresas
    SET status_enriquecimento = 'parcial',
        atualizado_em = NOW()
    WHERE id = $1 AND status_enriquecimento = 'pendente'
  `, [empresaId]);
}

export interface GoogleDadosOpcoes {
  /** Buscar @handle e seguidores do Instagram via DDG */
  coletarInstagram?: boolean;
  /** Buscar nota e total de avaliações no Google Maps */
  coletarNota?: boolean;
  /** Buscar URL do site do negócio */
  coletarSite?: boolean;
  /** Buscar telefone do negócio */
  coletarTelefone?: boolean;
  /** Buscar endereço completo */
  coletarEndereco?: boolean;
}

// ─── Enriquecer uma empresa ────────────────────────────────────
export async function enriquecerEmpresa(
  ctx: BrowserContext,
  empresa: { id: string; nome: string; cidade: string; uf?: string | null },
  dadosOpcoes: GoogleDadosOpcoes = {},
): Promise<EnrichmentResult> {
  const {
    coletarInstagram = true,
    coletarNota      = true,
    coletarSite      = true,
    coletarTelefone  = true,
    coletarEndereco  = true,
  } = dadosOpcoes;

  const erros: string[] = [];

  // Busca 1: Instagram
  let instagram: InstagramSnippet = { handle: null, seguidores: null };
  if (coletarInstagram) {
    try {
      instagram = await buscarInstagram(ctx, empresa.nome);
      await salvarInstagram(empresa.id, instagram);
    } catch (e) {
      erros.push(`instagram: ${(e as Error).message}`);
    }
    await randomDelay(2000, 4000);
  } else {
    console.log(`[google] "${empresa.nome}" — busca Instagram ignorada (flag desativada)`);
  }

  // Busca 2: Google Maps (apenas se tiver cidade para evitar resultados errados)
  let google: GoogleMapsSnippet = {
    nomeMapa: null, nota: null, totalAvaliacoes: null,
    siteMapa: null, telefoneMapa: null, enderecoMapa: null,
  };

  const coletarMaps = coletarNota || coletarSite || coletarTelefone || coletarEndereco;

  if (coletarMaps && empresa.cidade?.trim()) {
    try {
      let raw = await buscarGoogleMaps(ctx, empresa.nome, empresa.cidade, empresa.uf);

      // Fallback: se Maps não retornou nenhum dado útil, tenta Google Search
      const temDadosMaps = Object.values(raw).some(v => v != null);
      if (!temDadosMaps) {
        console.log(`[google] "${empresa.nome}" → Maps sem dados — tentando Google Search como fallback`);
        raw = await buscarGoogleSearch(ctx, empresa.nome, empresa.cidade);
      }

      // Aplica flags: zera campos desativados antes de salvar
      // (salvarGoogle usa ?? e acumularTexto, então null preserva o valor existente no banco)
      google = {
        nomeMapa:        raw.nomeMapa,
        nota:            coletarNota     ? raw.nota            : null,
        totalAvaliacoes: coletarNota     ? raw.totalAvaliacoes : null,
        siteMapa:        coletarSite     ? raw.siteMapa        : null,
        telefoneMapa:    coletarTelefone ? raw.telefoneMapa    : null,
        enderecoMapa:    coletarEndereco ? raw.enderecoMapa    : null,
        instagramHandle:    raw.instagramHandle,
        instagramSeguidores: raw.instagramSeguidores,
      };

      await salvarGoogle(empresa.id, google);

      // Fallback: usa Instagram encontrado na busca de negócio se a busca dedicada não achou
      if (coletarInstagram && !instagram.handle && google.instagramHandle) {
        instagram.handle = google.instagramHandle;
        instagram.seguidores = google.instagramSeguidores ?? instagram.seguidores;
        console.log(`[instagram] "${empresa.nome}" → fallback via busca de negócio: @${instagram.handle}`);
        await salvarInstagram(empresa.id, instagram);
      }
    } catch (e) {
      erros.push(`google: ${(e as Error).message}`);
    }
  } else if (!coletarMaps) {
    console.log(`[google] "${empresa.nome}" — busca Google Maps ignorada (todas as flags desativadas)`);
  } else {
    console.log(`[google] "${empresa.nome}" — cidade vazia, pulando busca Google Maps`);
  }

  // Timeline — sempre registra, mesmo sem dados encontrados
  try {
    const partes: string[] = [];
    if (instagram.handle) partes.push(`Instagram @${instagram.handle}`);
    if (instagram.seguidores) partes.push(`${instagram.seguidores.toLocaleString('pt-BR')} seguidores`);
    if (google.nota) partes.push(`Google ${google.nota}★`);
    if (google.totalAvaliacoes) partes.push(`${google.totalAvaliacoes} avaliações`);
    if (google.telefoneMapa) partes.push(`tel: ${google.telefoneMapa}`);

    const descricao = partes.length > 0
      ? `Enriquecimento via Google: ${partes.join(' · ')}`
      : `Enriquecimento via Google: nenhum dado encontrado`;

    await registrarTimeline(empresa.id, descricao);
    await atualizarStatusEnriquecimento(empresa.id);
  } catch { /* não crítico */ }

  return { empresaId: empresa.id, instagram, google, erros };
}

// ─── Enriquecer empresa única (cria/fecha browser próprio) ────
export async function enriquecerEmpresaUnica(
  empresa: { id: string; nome: string; cidade: string; uf?: string | null },
  dadosOpcoes?: GoogleDadosOpcoes,
): Promise<EnrichmentResult> {
  const browser = await getBrowser();
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    extraHTTPHeaders: { 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' },
  });
  await configurarCookiesConsentimento(ctx);
  try {
    return await enriquecerEmpresa(ctx, empresa, dadosOpcoes);
  } finally {
    await ctx.close().catch(() => {});
  }
}

// ─── Enriquecimento em lote (background) ──────────────────────

/**
 * Score de prioridade ICP para ordenar o enriquecimento.
 * Foca nas marcenarias com maior potencial de compra da Gabster:
 *  - Porte ME/EPP (não MEI — pequeno demais; não GRANDE — já tem software)
 *  - Ativas há mais de 2 anos
 *  - Nos estados com maior mercado moveleiro
 */
const ESTADOS_PRIORITARIOS = `'SP','SC','RS','PR','MG','RJ','ES','GO','MT','MS'`;
const PORTES_ICP = `'ME','EPP'`;

export async function iniciarEnriquecimentoLote(opcoes: {
  lote?: number;
  apenasVazios?: boolean;
  segmentos?: string[];
  priorizarICP?: boolean;
  priorizarComInstagram?: boolean; // empresas com @handle mapeado primeiro
  uf?: string;
} & GoogleDadosOpcoes): Promise<void> {
  if (progresso.rodando) {
    throw new Error('Enriquecimento já em andamento.');
  }

  const {
    lote = 3, apenasVazios = true, segmentos, priorizarICP = false, priorizarComInstagram = false, uf,
    coletarInstagram = true,
    coletarNota      = true,
    coletarSite      = true,
    coletarTelefone  = true,
    coletarEndereco  = true,
  } = opcoes;
  const dadosOpcoes: GoogleDadosOpcoes = { coletarInstagram, coletarNota, coletarSite, coletarTelefone, coletarEndereco };

  // Consulta empresas a enriquecer
  const segmentoClause = segmentos?.length
    ? `AND e.segmento IN (${segmentos.map((_, i) => `$${i + 1}`).join(',')})`
    : '';

  const ufClause = uf ? `AND e.uf = '${uf.toUpperCase().slice(0, 2)}'` : '';

  const whereVazios = apenasVazios
    ? `AND NOT EXISTS (
         SELECT 1 FROM presenca_digital pd WHERE pd.empresa_id = e.id
           AND (pd.instagram_handle IS NOT NULL OR pd.ig_seguidores IS NOT NULL)
       )
       AND NOT EXISTS (
         SELECT 1 FROM google_data gd WHERE gd.empresa_id = e.id
           AND (gd.nota IS NOT NULL OR gd.total_avaliacoes IS NOT NULL)
       )`
    : '';

  // Ordenação por prioridade ICP:
  // Pontua cada empresa com um score de prioridade sem excluir nenhuma —
  // garante que as mais relevantes sejam enriquecidas primeiro.
  // Bônus de Instagram: +4 pontos para empresas que já têm @handle mapeado
  // Essas empresas têm mais dados úteis e o Maps enriquece ainda mais o perfil
  const instagramBonus = priorizarComInstagram
    ? `+ CASE WHEN EXISTS (
         SELECT 1 FROM presenca_digital pd
         WHERE pd.empresa_id = e.id AND pd.instagram_handle IS NOT NULL
       ) THEN 4 ELSE 0 END`
    : '';

  const orderBy = (priorizarICP || priorizarComInstagram)
    ? `
      ORDER BY (
        ${priorizarComInstagram ? `-- Instagram mapeado: +4 pontos
        CASE WHEN EXISTS (
          SELECT 1 FROM presenca_digital pd
          WHERE pd.empresa_id = e.id AND pd.instagram_handle IS NOT NULL
        ) THEN 4 ELSE 0 END` : '0'}
        ${priorizarICP ? `
        -- Porte ME/EPP: +3 pontos
        + CASE WHEN e.porte IN (${PORTES_ICP}) THEN 3 ELSE 0 END
        -- Estado prioritário: +2 pontos
        + CASE WHEN e.uf IN (${ESTADOS_PRIORITARIOS}) THEN 2 ELSE 0 END
        -- Empresa antiga (> 5 anos): +1 ponto
        + CASE WHEN e.data_abertura < NOW() - INTERVAL '5 years' THEN 1 ELSE 0 END
        -- ICP score alto: +2 pontos
        + CASE WHEN e.icp_score >= 60 THEN 2 ELSE 0 END` : ''}
      ) DESC,
      e.criado_em DESC
    `
    : `ORDER BY e.criado_em DESC`;

  const params = segmentos?.length ? segmentos : [];
  const { rows } = await pool.query<{ id: string; nome: string; cidade: string; uf: string | null }>(`
    SELECT e.id,
           COALESCE(e.nome_fantasia, e.razao_social) AS nome,
           COALESCE(e.municipio, '') AS cidade,
           e.uf
    FROM empresas e
    WHERE e.deletado_em IS NULL
      AND e.situacao_cadastral = 'ATIVA'
      ${segmentoClause}
      ${whereVazios}
      ${ufClause}
    ${orderBy}
  `, params);

  if (priorizarICP) {
    console.log(`[enriquecimento] 🎯 Modo ICP ativo — ME/EPP nos estados prioritários primeiro`);
  }

  const empresas = rows;
  progresso.rodando = true;
  progresso.pararLote = false;
  progresso.total = empresas.length;
  progresso.processados = 0;
  progresso.ok = 0;
  progresso.erros = 0;
  progresso.iniciadoEm = new Date();
  progresso.empresasComErro = [];

  console.log(`[enriquecimento] 🔍 ${empresas.length} empresa(s) para enriquecer | lotes de ${lote}${uf ? ` | UF: ${uf}` : ''}`);

  // Roda em background
  (async () => {
    let ctx: BrowserContext | null = null;
    let foiParado = false;
    try {
      const browser = await getBrowser();
      ctx = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        locale: 'pt-BR',
        timezoneId: 'America/Sao_Paulo',
        extraHTTPHeaders: { 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' },
      });
      await configurarCookiesConsentimento(ctx);

      for (let i = 0; i < empresas.length; i += lote) {
        // ── Verifica parar ──────────────────────────────────
        if (progresso.pararLote) {
          foiParado = true;
          console.log('[enriquecimento] 🛑 Lote interrompido pelo usuário.');
          break;
        }

        const batch = empresas.slice(i, i + lote);

        // Lote SEQUENCIAL (Google bloqueia paralelo agressivo)
        for (const emp of batch) {
          if (progresso.pararLote) { foiParado = true; break; }
          let erroMsg: string | undefined;
          try {
            await enriquecerEmpresa(ctx, emp, dadosOpcoes);
            progresso.ok++;
          } catch (e) {
            erroMsg = (e as Error).message;
            progresso.erros++;
            progresso.empresasComErro.push({ id: emp.id, nome: emp.nome, cidade: emp.cidade, erro: erroMsg });
            console.warn(`[enriquecimento] ✗ ${emp.nome}: ${erroMsg}`);
          } finally {
            progresso.processados++;
            progresso.ultimasEmpresas.unshift({ nome: emp.nome, ok: !erroMsg, erro: erroMsg, ts: new Date() });
            if (progresso.ultimasEmpresas.length > 100) progresso.ultimasEmpresas.length = 100;
          }

          // Pausa entre empresas (anti-rate-limit — mais conservador com Bing)
          if (!progresso.pararLote) await randomDelay(8000, 15000);
        }
        if (foiParado) break;

        // Log de progresso
        const pct = ((progresso.processados / progresso.total) * 100).toFixed(0);
        const elapsed = Math.round((Date.now() - progresso.iniciadoEm!.getTime()) / 1000);
        console.log(
          `[enriquecimento] ${pct.padStart(3)}% — ${progresso.processados}/${progresso.total}` +
          ` | ✓ ${progresso.ok} | ✗ ${progresso.erros} | ${elapsed}s`,
        );

        // Pausa maior entre lotes
        if (i + lote < empresas.length && !progresso.pararLote) {
          await randomDelay(5000, 10_000);
        }
      }
    } catch (e) {
      console.error('[enriquecimento] Erro fatal no lote:', (e as Error).message);
    } finally {
      await ctx?.close().catch(() => {});
      // Registra no histórico (últimos 20)
      if (progresso.iniciadoEm) {
        progresso.historico.unshift({
          iniciadoEm:   progresso.iniciadoEm,
          finalizadoEm: new Date(),
          total:        progresso.total,
          ok:           progresso.ok,
          erros:        progresso.erros,
          parado:       foiParado,
        });
        if (progresso.historico.length > 20) progresso.historico.length = 20;
      }
      progresso.rodando = false;
      progresso.pararLote = false;
      const elapsed = Math.round((Date.now() - (progresso.iniciadoEm?.getTime() ?? Date.now())) / 1000);
      console.log(
        `[enriquecimento] ${foiParado ? '🛑 Parado' : '✅ Concluído'} em ${elapsed}s — ✓ ${progresso.ok} | ✗ ${progresso.erros}`,
      );
      logBus.emit('agent-complete', { agente: 'google', ok: progresso.ok, erros: progresso.erros, parado: foiParado });
    }
  })();
}

/**
 * Reprocessa apenas as empresas que falharam no último lote.
 */
export async function reprocessarErrosGg(dadosOpcoes?: GoogleDadosOpcoes): Promise<void> {
  if (progresso.rodando) throw new Error('Enriquecimento já em andamento.');
  const falhas = [...progresso.empresasComErro];
  if (falhas.length === 0) throw new Error('Nenhuma empresa com erro para reprocessar.');

  progresso.rodando = true;
  progresso.pararLote = false;
  progresso.total = falhas.length;
  progresso.processados = 0;
  progresso.ok = 0;
  progresso.erros = 0;
  progresso.iniciadoEm = new Date();
  progresso.empresasComErro = [];

  console.log(`[enriquecimento] 🔄 Reprocessando ${falhas.length} empresa(s) com erro`);

  (async () => {
    let ctx: BrowserContext | null = null;
    let foiParado = false;
    try {
      const browser = await getBrowser();
      ctx = await browser.newContext({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        locale: 'pt-BR', timezoneId: 'America/Sao_Paulo',
        extraHTTPHeaders: { 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' },
      });
      await configurarCookiesConsentimento(ctx);
      for (const emp of falhas) {
        if (progresso.pararLote) { foiParado = true; break; }
        let erroMsg: string | undefined;
        try {
          await enriquecerEmpresa(ctx, emp, dadosOpcoes);
          progresso.ok++;
        } catch (e) {
          erroMsg = (e as Error).message;
          progresso.erros++;
          progresso.empresasComErro.push({ ...emp, erro: erroMsg });
          console.warn(`[enriquecimento] ✗ ${emp.nome}: ${erroMsg}`);
        } finally {
          progresso.processados++;
          progresso.ultimasEmpresas.unshift({ nome: emp.nome, ok: !erroMsg, erro: erroMsg, ts: new Date() });
          if (progresso.ultimasEmpresas.length > 100) progresso.ultimasEmpresas.length = 100;
        }
        if (!progresso.pararLote) await randomDelay(8000, 15000);
      }
    } catch (e) {
      console.error('[enriquecimento] Erro no reprocessamento:', (e as Error).message);
    } finally {
      await ctx?.close().catch(() => {});
      if (progresso.iniciadoEm) {
        progresso.historico.unshift({ iniciadoEm: progresso.iniciadoEm, finalizadoEm: new Date(), total: progresso.total, ok: progresso.ok, erros: progresso.erros, parado: foiParado });
        if (progresso.historico.length > 20) progresso.historico.length = 20;
      }
      progresso.rodando = false;
      progresso.pararLote = false;
      console.log(`[enriquecimento] 🔄 Reprocessamento concluído — ✓ ${progresso.ok} | ✗ ${progresso.erros}`);
      logBus.emit('agent-complete', { agente: 'google', ok: progresso.ok, erros: progresso.erros, parado: foiParado });
    }
  })();
}
