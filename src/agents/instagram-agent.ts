/**
 * GABSTER ATLAS — Agente de Enriquecimento via Instagram
 *
 * Fluxo por empresa:
 *  1. Se tem @handle → visita instagram.com/{handle} diretamente
 *     Se não tem    → busca no Google por "{nome} {cidade} site:instagram.com"
 *  2. Extrai perfil: seguidores, seguindo, posts, bio, verificado
 *  3. Coleta últimas 10 postagens: curtidas, comentários, data
 *  4. Analisa últimas 50 postagens: detecta arquitetos marcados/mencionados
 *  5. Salva: presenca_digital + ig_posts (criada se não existir) + relacionamentos
 *
 * Requer:
 *   npm install playwright playwright-extra puppeteer-extra-plugin-stealth
 *   npx playwright install chromium
 */

import {
  chromium as chromiumBase,
  type Browser,
  type BrowserContext,
  type Page,
} from 'playwright';
import { pool } from '../db/index.js';
import { logBus } from '../services/log-stream.service.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_FILE = process.env.IG_SESSION_FILE
  ? path.resolve(process.cwd(), process.env.IG_SESSION_FILE)
  : path.resolve(__dirname, '../../data/ig-session.json');

// ─── Stealth (reutiliza mesma lógica do google-enrichment) ────
let _chromiumStealth: typeof chromiumBase | null = null;
async function getChromium(): Promise<typeof chromiumBase> {
  if (_chromiumStealth) return _chromiumStealth;
  try {
    const { chromium: pwExtra } = await import('playwright-extra');
    const { default: StealthPlugin } = await import('puppeteer-extra-plugin-stealth');
    (pwExtra as typeof chromiumBase & { use: (p: unknown) => void }).use(StealthPlugin());
    _chromiumStealth = pwExtra as unknown as typeof chromiumBase;
    console.log('[ig-agent] ✅ Modo stealth ativo');
  } catch {
    _chromiumStealth = chromiumBase;
    console.warn('[ig-agent] ⚠️ playwright-extra não instalado — usando modo padrão');
  }
  return _chromiumStealth;
}

// ─── Tipos ────────────────────────────────────────────────────

export interface IgPerfil {
  handle: string;
  nomeExibido: string | null;
  bio: string | null;
  seguidores: number | null;
  seguindo: number | null;
  totalPosts: number | null;
  verificado: boolean;
  ultimaPostagem: string | null; // ISO date
  siteUrl: string | null;        // URL do site externo cadastrado no perfil
}

export interface IgPost {
  shortcode: string;
  url: string;
  dataPost: string | null;
  curtidas: number | null;
  comentarios: number | null;
  legenda: string | null;
  temArquiteto: boolean;
  arquitetoHandle: string | null;
  arquitetoNome: string | null;
  snippetLegenda: string | null;
  /** Usuários marcados diretamente na foto (edge_media_to_tagged_user) */
  marcadosNaFoto: Array<{ handle: string; nomeCompleto: string | null }>;
  /** Post fixado no topo do grid (não representa a última atividade real) */
  fixado?: boolean;
  /** Softwares detectados na legenda (hashtags ou menções) */
  softwaresMencionados: string[];
}

// Softwares relevantes para o setor moveleiro — concorrentes e ferramentas de mercado
const SOFTWARE_KEYWORDS: Array<{ nome: string; padrao: RegExp }> = [
  { nome: 'SketchUp',   padrao: /sketchup|sketch\s*up/i },
  { nome: 'Promob',     padrao: /promob/i },
  { nome: 'Casoca',     padrao: /casoca/i },
  { nome: 'ClubCasa',   padrao: /clubcasa|club\s*casa/i },
  { nome: 'DinaBox',    padrao: /dinabox|dina\s*box/i },
  { nome: 'CalcMe',     padrao: /calcme|calc\s*me/i },
  { nome: 'AutoCAD',    padrao: /autocad|auto\s*cad/i },
  { nome: 'CasaDecor',  padrao: /casadecor|casa\s*decor/i },
  { nome: 'CorteCerto', padrao: /cortecerto|corte\s*certo/i },
];

/** Detecta menções de software na legenda de um post */
function detectarSoftwares(texto: string): string[] {
  if (!texto) return [];
  return SOFTWARE_KEYWORDS
    .filter(sw => sw.padrao.test(texto))
    .map(sw => sw.nome);
}

export interface IgArquiteto {
  handle: string;
  nome: string | null;
  tipoRelacao: string;   // 'mencionado' | 'collab' | 'parceria'
  snippetLegenda: string | null;
  postUrl: string | null;
}

export interface IgEnrichmentResult {
  empresaId: string;
  handle: string | null;
  perfil: IgPerfil | null;
  posts: IgPost[];
  arquitetos: IgArquiteto[];
  erros: string[];
}

// ─── Estado do agente (lote) ──────────────────────────────────

export interface IgRunRecord {
  iniciadoEm: Date;
  finalizadoEm: Date;
  total: number;
  ok: number;
  erros: number;
  parado: boolean;
}

export interface IgProcessedEntry {
  nome: string;
  handle: string | null;
  ok: boolean;
  erro?: string;
  ts: Date;
}

export interface IgFailedEntry {
  id: string;
  nome: string;
  cidade: string;
  handle: string | null;
  erro: string;
}

export interface IgAgentProgress {
  rodando: boolean;
  pararLote: boolean;
  total: number;
  processados: number;
  ok: number;
  erros: number;
  iniciadoEm: Date | null;
  historico: IgRunRecord[];
  ultimasEmpresas: IgProcessedEntry[];   // últimas 100 (rolling)
  empresasComErro: IgFailedEntry[];      // falhas do lote atual/último
}

export const progressoIg: IgAgentProgress = {
  rodando: false, pararLote: false, total: 0, processados: 0,
  ok: 0, erros: 0, iniciadoEm: null, historico: [],
  ultimasEmpresas: [], empresasComErro: [],
};

// ─── Browser + Context singleton ─────────────────────────────
// Mantemos um único browser E um único contexto abertos entre chamadas,
// preservando cookies, fingerprint e histórico de navegação —
// comportamento mais próximo de um humano real.

let _browser: Browser | null = null;
let _ctx: BrowserContext | null = null;
let _loginGarantido = false; // evita re-checar login a cada empresa

// Página persistente do Instagram — navega de URL em URL ao invés de abrir/fechar abas.
// Isso reduz o padrão de abertura/fechamento rápido de abas que a Meta detecta como bot.
let _igPage: import('playwright').Page | null = null;

/** Retorna (ou cria) a página persistente do Instagram dentro do contexto ativo. */
async function getIgPage(ctx: BrowserContext): Promise<import('playwright').Page> {
  if (!_igPage || _igPage.isClosed()) {
    _igPage = await ctx.newPage();
    console.log('[ig-agent] 📄 Página Instagram criada (persistente)');
  }
  return _igPage;
}

// Página persistente de busca (Google) — evita abrir/fechar aba a cada empresa.
let _searchPage: import('playwright').Page | null = null;

// Quando o Google bloqueia com CAPTCHA persistente, registramos o timestamp do bloqueio.
// Buscas são suspensas até o dia seguinte (sessão nova) para deixar o IP descansar.
let _googleBloqueadoAte: number = 0; // timestamp ms; 0 = não bloqueado
export function googleEstaBloqueado(): boolean {
  return Date.now() < _googleBloqueadoAte;
}
export function bloquearGooglePorUmDia(): void {
  _googleBloqueadoAte = Date.now() + 24 * 60 * 60 * 1000;
  const msg = '[ig-agent] 🚫 Google bloqueado por CAPTCHA persistente. Buscas suspensas por 24h — retome o agente amanhã.';
  console.warn(msg);
  logBus.emit('log', { nivel: 'warn', msg });
}

/** Retorna (ou cria) a página persistente de busca dentro do contexto ativo. */
async function getSearchPage(ctx: BrowserContext): Promise<import('playwright').Page> {
  if (!_searchPage || _searchPage.isClosed()) {
    _searchPage = await ctx.newPage();
    console.log('[ig-agent] 🔍 Página de busca criada (persistente)');
  }
  return _searchPage;
}

// UA de desktop — o Instagram com UA mobile (iPhone) redireciona para "Abrir no app"
// e não renderiza o formulário de login. Desktop resolve isso e também serve bem
// para scraping de perfis (o stealth plugin cuida do anti-bot).
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const CTX_OPTIONS = {
  userAgent: DESKTOP_UA,
  locale: 'pt-BR',
  timezoneId: 'America/Sao_Paulo',
  viewport: { width: 1280, height: 900 },
  extraHTTPHeaders: { 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' },
} as const;

async function getBrowser(): Promise<Browser> {
  if (!_browser || !_browser.isConnected()) {
    const chromium = await getChromium();
    _browser = await chromium.launch({
      headless: false,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-shm-usage',
        '--window-size=1280,900',
        '--start-maximized',
      ],
    });
    // Browser novo → contexto anterior inválido
    _ctx = null;
    _loginGarantido = false;
  }
  return _browser;
}

/** Retorna (ou cria) o contexto persistente compartilhado entre todas as operações. */
async function getContext(): Promise<BrowserContext> {
  const browser = await getBrowser();
  if (!_ctx) {
    _ctx = await browser.newContext(CTX_OPTIONS);
    _loginGarantido = false;
    console.log('[ig-agent] 🌐 Novo contexto de browser criado');
  }
  return _ctx;
}

export async function fecharBrowserIg(): Promise<void> {
  _loginGarantido = false;
  _igPage = null;
  _searchPage = null;
  _ctx = null;
  if (_browser) { await _browser.close().catch(() => {}); _browser = null; }
}

// ─── Sessão persistente do Instagram ─────────────────────────

/**
 * Fonte de verdade para autenticação: presença do cookie `sessionid`.
 * É muito mais confiável do que inspecionar o HTML da página, pois o Instagram
 * pode mostrar a home (URL sem /accounts/login) mesmo sem estar logado
 * ("soft wall") — o sessionid nunca mente.
 */
async function temSessionId(ctx: BrowserContext): Promise<boolean> {
  try {
    // Sem filtro de URL — o sessionid pode estar no domínio .instagram.com (sem www)
    // e filtrar por 'https://www.instagram.com' pode excluí-lo incorretamente.
    const all = await ctx.cookies();
    const igCookies = all.filter(c => c.domain.includes('instagram'));
    const sid    = igCookies.find(c => c.name === 'sessionid');
    const dsUser = igCookies.find(c => c.name === 'ds_user_id'); // backup: user ID pós-login
    const valido = !!(sid?.value) || !!(dsUser?.value);
    console.log(
      `[ig-agent] 🍪 Instagram cookies (${igCookies.length} total) | ` +
      `sessionid=${sid?.value ? `${sid.value.slice(0, 8)}...` : 'N/A'} | ` +
      `ds_user_id=${dsUser?.value || 'N/A'} → ${valido ? '✅ logado' : '❌ não logado'}`,
    );
    return valido;
  } catch { return false; }
}

/** Verifica se existe um session file com sessionid válido (< 20 dias) */
function sessaoExiste(): boolean {
  try {
    if (!fs.existsSync(SESSION_FILE)) return false;
    const stat = fs.statSync(SESSION_FILE);
    if (Date.now() - stat.mtimeMs > 20 * 24 * 60 * 60 * 1000) return false;
    // Checa se o arquivo contém sessionid (não apenas cookies de tracking)
    const raw  = fs.readFileSync(SESSION_FILE, 'utf-8');
    const list = JSON.parse(raw) as Array<{ name: string }>;
    return list.some(c => c.name === 'sessionid');
  } catch { return false; }
}

/** Carrega cookies salvos para o contexto */
async function carregarSessao(ctx: BrowserContext): Promise<boolean> {
  try {
    if (!sessaoExiste()) {
      console.log('[ig-agent] 📂 Sem sessão salva válida com sessionid');
      return false;
    }
    const raw = fs.readFileSync(SESSION_FILE, 'utf-8');
    const cookies = JSON.parse(raw);
    await ctx.addCookies(cookies);
    console.log('[ig-agent] 🍪 Sessão carregada de arquivo');
    return true;
  } catch (e) {
    console.warn(`[ig-agent] ⚠️ Falha ao carregar sessão: ${(e as Error).message}`);
    return false;
  }
}

/** Salva cookies atuais do contexto em arquivo (apenas se tiver sessionid) */
async function salvarSessao(ctx: BrowserContext): Promise<void> {
  try {
    const cookies   = await ctx.cookies();
    const igCookies = cookies.filter(c => c.domain.includes('instagram'));
    const temSid    = igCookies.some(c => c.name === 'sessionid');
    if (!temSid) {
      console.warn('[ig-agent] ⚠️ Não salvando sessão — sessionid ausente (não autenticado)');
      return;
    }
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(igCookies, null, 2), 'utf-8');
    console.log(`[ig-agent] 💾 Sessão salva em ${SESSION_FILE} (${igCookies.length} cookies)`);
  } catch (e) {
    console.warn(`[ig-agent] ⚠️ Falha ao salvar sessão: ${(e as Error).message}`);
  }
}

/**
 * Detecta sinais de "não autenticado" na URL ou no texto da página.
 * Cobre tanto a página /accounts/login quanto o "soft wall" do Instagram
 * (onde a URL permanece na home mas mostra "Entrar / Cadastre-se").
 */
function estaDeslogado(url: string, bodyText: string): boolean {
  // URLs de autenticação / fluxos intermediários = definitivamente não logado
  if (
    url.includes('/accounts/login') ||
    url.includes('/challenge/') ||
    url.includes('/auth_platform/') ||   // recaptcha, OTP, etc.
    url.includes('/accounts/onetap/') ||
    url.includes('/two_factor')
  ) return true;
  const NOT_LOGGED = [
    'Cadastre-se',          // PT — aparece apenas no soft-wall
    'Cadastre-se e não perca',
    'Log in',               // EN
    'Sign up',
    'Fazer login',
    'Faça login',
  ];
  return NOT_LOGGED.some(s => bodyText.includes(s));
}

// ─── Detecção e espera de CAPTCHA / Challenge ────────────────

const CAPTCHA_WAIT_MS = 5 * 60_000; // 5 minutos para resolução manual
const CAPTCHA_POLL_MS = 3_000;

const CAPTCHA_TEXTS = [
  'Confirme sua identidade',
  'Confirm your identity',
  'Verificação necessária',
  'Verification required',
  'Conta suspensa',
  'Account suspended',
  'Verificar que você é humano',
  "Verify you're human",
  'Não foi possível continuar',
  "We couldn't continue",
  'Suspeita de atividade incomum',
  'Unusual activity detected',
  'Solicitação de confirmação',
  'Confirme que você não é um robô',
  "Confirm you're not a robot",
];

/**
 * Verifica se a página atual exibe um CAPTCHA ou checkpoint.
 * Retorna o motivo (string) ou null se tudo ok.
 */
async function detectarCaptcha(page: Page): Promise<string | null> {
  try {
    const url = page.url();

    // Challenge por URL
    if (url.includes('/challenge/'))           return 'url:challenge';
    if (url.includes('/checkpoint/'))          return 'url:checkpoint';
    if (url.includes('/auth_platform/'))       return 'url:auth_platform';
    if (url.includes('challenge_required'))    return 'url:challenge_required';
    if (url.includes('/suspended/'))           return 'url:suspended';
    if (url.includes('/consent/'))             return 'url:consent';

    // reCAPTCHA iframe embutido
    const temIframe = await page
      .$('iframe[src*="recaptcha"], iframe[src*="captcha"], iframe[src*="hcaptcha"]')
      .then(el => !!el)
      .catch(() => false);
    if (temIframe) return 'recaptcha_iframe';

    // Textos de checkpoint na página
    const body = await page.evaluate(() => document.body?.innerText?.slice(0, 800) || '').catch(() => '');
    for (const txt of CAPTCHA_TEXTS) {
      if (body.includes(txt)) return `text:${txt.slice(0, 40)}`;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Se detectar CAPTCHA/challenge: pausa o agente, loga aviso e faz
 * polling a cada 3s até o usuário resolver (máx 5 min).
 * Retorna true se resolvido, false se timeout.
 */
async function aguardarResolucaoCaptcha(page: Page, motivo: string): Promise<boolean> {
  const aviso = `[ig-agent] 🔒 CAPTCHA detectado (${motivo}) — resolva no browser. Aguardando até ${CAPTCHA_WAIT_MS / 60_000} min...`;
  console.warn(aviso);
  logBus.emit('log', { nivel: 'warn', msg: aviso });

  const inicio = Date.now();
  while (Date.now() - inicio < CAPTCHA_WAIT_MS) {
    await delay(CAPTCHA_POLL_MS);
    const ainda = await detectarCaptcha(page);
    if (!ainda) {
      const ok = '[ig-agent] ✅ CAPTCHA resolvido — retomando enriquecimento...';
      console.log(ok);
      logBus.emit('log', { nivel: 'info', msg: ok });
      await randomDelay(2000, 3000); // breve pausa antes de continuar
      return true;
    }
  }

  const timeout = '[ig-agent] ⏰ Timeout aguardando resolução do CAPTCHA — empresa pulada.';
  console.error(timeout);
  logBus.emit('log', { nivel: 'erro', msg: timeout });
  return false;
}

/**
 * Checa se há CAPTCHA logo após uma navegação. Aguarda se necessário.
 * Retorna false se o CAPTCHA não foi resolvido e deve pular a empresa.
 */
async function checarCaptchaAposNavegacao(page: Page): Promise<boolean> {
  const motivo = await detectarCaptcha(page);
  if (!motivo) return true;
  return aguardarResolucaoCaptcha(page, motivo);
}

/**
 * Tenta logar no Instagram de forma automática (credenciais do .env).
 * Se não tiver credenciais, abre o browser e aguarda login manual (30s).
 * Retorna true se o login foi bem-sucedido.
 */
export async function logarInstagram(ctx: BrowserContext): Promise<boolean> {
  const page = await ctx.newPage();
  let loginSucesso = false;

  try {
    // ── Verifica sessionid antes de abrir qualquer página ────
    if (await temSessionId(ctx)) {
      console.log('[ig-agent] ✅ Já logado (sessionid presente) — abrindo home');
      loginSucesso = true;
      // Navega para home para mostrar visualmente que está logado
      await page.goto('https://www.instagram.com/', {
        waitUntil: 'domcontentloaded', timeout: 20_000,
      }).catch(() => {});
      return true;
    }

    // ── Sem sessionid: abre a tela de login ──────────────────
    await page.goto('https://www.instagram.com/', {
      waitUntil: 'networkidle', timeout: 30_000,
    });
    await randomDelay(2000, 3000);
    console.log(`[ig-agent] 📍 URL após navegação: ${page.url()}`);

    // ── Trata tela "onetap" (conta salva sem formulário) ──────
    if (page.url().includes('/accounts/onetap/')) {
      console.log('[ig-agent] 🔑 Tela onetap detectada — clicando em Continuar...');
      try {
        // Botão principal de "Continuar como [conta]"
        await page.click('button[type="button"]', { timeout: 8_000 });
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        await randomDelay(2000, 3000);
        console.log(`[ig-agent] 📍 URL pós-onetap: ${page.url()}`);

        if (await temSessionId(ctx)) {
          console.log('[ig-agent] ✅ Login via onetap bem-sucedido');
          await salvarSessao(ctx);
          loginSucesso = true;
          return true;
        }

        // onetap não gerou sessionid → vai para o formulário padrão
        console.log('[ig-agent] ℹ️ onetap sem sessionid — indo para formulário padrão');
        await page.goto('https://www.instagram.com/accounts/login/?hl=pt-br', {
          waitUntil: 'networkidle', timeout: 20_000,
        }).catch(() => {});
        await randomDelay(2000, 3000);
      } catch (e) {
        console.warn(`[ig-agent] ⚠️ Erro no onetap: ${(e as Error).message} — indo para formulário`);
        await page.goto('https://www.instagram.com/accounts/login/?hl=pt-br', {
          waitUntil: 'networkidle', timeout: 20_000,
        }).catch(() => {});
        await randomDelay(2000, 3000);
      }
    }

    const username = process.env.IG_USERNAME?.trim();
    const password = process.env.IG_PASSWORD?.trim();

    if (username && password) {
      // ── Login automático via formulário ──────────────────────
      // Envolto em try/catch próprio: se falhar (recaptcha, seletor não encontrado),
      // cai no modo manual sem abortar todo o fluxo.
      try {
        console.log(`[ig-agent] 🔐 Tentando login automático como ${username}... (url: ${page.url()})`);

        // Dispensa popup "Abrir no app" / cookie banner se aparecer
        await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const dismiss = btns.find(b => /não agora|not now|fechar|close|aceitar|accept/i.test(b.textContent || ''));
          dismiss?.click();
        }).catch(() => {});
        await randomDelay(1000, 2000);

        // Aguarda o campo de usuário ficar visível
        const usernameSelector = [
          'input[name="username"]',
          'input[autocomplete="username"]',
          'input[aria-label*="usuário"]',
          'input[aria-label*="user"]',
          'input[aria-label*="email"]',
          'input[aria-label*="telefone"]',
        ].join(', ');

        await page.waitForSelector(usernameSelector, { state: 'visible', timeout: 20_000 });
        await page.fill(usernameSelector, username);
        await randomDelay(500, 1000);

        const passwordSelector = 'input[name="password"], input[type="password"]';
        await page.waitForSelector(passwordSelector, { state: 'visible', timeout: 10_000 });
        await page.fill(passwordSelector, password);
        await randomDelay(500, 1000);
        await page.click('button[type="submit"]');

        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        await randomDelay(3000, 5000);

        // 2FA / challenge
        if (page.url().includes('/challenge/') || page.url().includes('/two_factor')) {
          console.warn('[ig-agent] ⚠️ 2FA detectado — resolva no browser. Aguardando 120s...');
          await page.waitForURL('https://www.instagram.com/**', { timeout: 120_000 }).catch(() => {});
          await randomDelay(2000, 3000);
        }

        // Fonte de verdade: sessionid aparece nos cookies após login bem-sucedido
        await randomDelay(1000, 2000);
        if (await temSessionId(ctx)) {
          console.log('[ig-agent] ✅ Login automático bem-sucedido (sessionid confirmado)');
          await salvarSessao(ctx);
          loginSucesso = true;
          return true;
        }
        console.warn('[ig-agent] ⚠️ Login automático falhou — sem sessionid após submit');
      } catch (autoErr) {
        console.warn(`[ig-agent] ⚠️ Auto-login bloqueado (${(autoErr as Error).message.split('\n')[0]}) — aguardando login manual no browser aberto...`);
      }
      // FALLTHROUGH para o modo manual abaixo (browser continua aberto)
    }

    {
      // ── Login manual (sem credenciais ou fallback de auto-login) ──
      // Polling a cada 3s checando o sessionid nos cookies.
      console.log(
        '[ig-agent] ℹ️ Aguardando login manual no browser aberto...\n' +
        '           → Faça login (ou complete o captcha) e o agente detectará automaticamente\n' +
        '           → Aguardando até 3 minutos',
      );

      const TIMEOUT_MS = 180_000;
      const POLL_MS    = 3_000;
      const startTime  = Date.now();
      let sucesso      = false;

      while (Date.now() - startTime < TIMEOUT_MS) {
        await delay(POLL_MS);
        try {
          // Verificação primária: cookie sessionid/ds_user_id
          if (await temSessionId(ctx)) {
            console.log('[ig-agent] ✅ Login detectado via cookie');
            sucesso = true; break;
          }

          // Verificação de backup: estado da página
          // - Partimos de /accounts/login/ (que TEM "Cadastre-se" = deslogado)
          // - Após login real, Instagram redireciona para o feed (SEM "Cadastre-se")
          // - Isso detecta autenticação mesmo quando cookies não são capturados via ctx.cookies()
          const currentUrl  = page.url();
          const currentBody = await page.evaluate(
            () => document.body?.innerText?.slice(0, 400) || '',
          ).catch(() => '');
          console.log(`[ig-agent] 🔍 Poll — url: ${currentUrl.slice(0, 60)} | body[:80]: ${currentBody.slice(0, 80).replace(/\n/g, ' ')}`);

          // Só confirma login via página se a URL for de fato o feed do Instagram
          // (não uma página de auth/recaptcha sem "Cadastre-se")
          const eFeed = currentUrl.startsWith('https://www.instagram.com/')
            && !estaDeslogado(currentUrl, currentBody);
          if (eFeed) {
            console.log('[ig-agent] ✅ Login detectado via estado da página (feed sem Cadastre-se)');
            // Verificação adicional: tenta confirmar com sessionid
            if (await temSessionId(ctx)) {
              sucesso = true; break;
            }
            // Feed visível mas sem sessionid ainda — aguarda mais um ciclo
            console.log('[ig-agent] ℹ️ Feed detectado mas sessionid ainda ausente — aguardando...');
          }
        } catch (e) {
          console.warn(`[ig-agent] ⚠️ Poll error: ${(e as Error).message}`);
          break;
        }
      }

      // Check final: cobre o caso do login acontecer no exato momento do timeout
      if (!sucesso) {
        sucesso = await temSessionId(ctx);
        if (!sucesso) {
          try {
            const u = page.url();
            const b = await page.evaluate(() => document.body?.innerText?.slice(0, 400) || '').catch(() => '');
            sucesso = !estaDeslogado(u, b);
            if (sucesso) console.log('[ig-agent] ✅ Login detectado no check pós-timeout (página)');
          } catch { /* ignora */ }
        }
      }

      if (sucesso) {
        console.log('[ig-agent] ✅ Login manual detectado (sessionid) — salvando sessão');
        await salvarSessao(ctx);
        loginSucesso = true;
        return true;
      }
      console.warn('[ig-agent] ⚠️ Tempo esgotado sem login manual (sessionid não detectado)');
      return false;
    }
  } catch (e) {
    console.error(`[ig-agent] ❌ Erro no login: ${(e as Error).message}`);
    return false;
  } finally {
    // NUNCA fecha o browser — mantém o contexto vivo independente do resultado.
    // Se logado: navega para a home para mostrar o estado visualmente.
    // Se não logado: deixa na tela de login para o usuário tentar de novo.
    if (loginSucesso) {
      page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 10_000 })
        .catch(() => {});
    }
    // page nunca é fechada — acumular páginas é aceitável dado o volume baixo de logins
  }
}

/**
 * Garante que o contexto está logado no Instagram.
 * Se a sessão existir, carrega os cookies. Caso contrário, faz login.
 * Retorna true se estiver autenticado.
 */
export async function garantirLogin(ctx: BrowserContext): Promise<boolean> {
  // 1. Carrega sessão do arquivo (só prossegue se tiver sessionid salvo)
  await carregarSessao(ctx);

  // 2. Verifica sessionid nos cookies do contexto (fonte de verdade)
  if (await temSessionId(ctx)) {
    console.log('[ig-agent] ✅ Sessão válida (sessionid presente)');
    return true;
  }

  console.log('[ig-agent] 🔑 Sem sessionid — iniciando login...');
  // 3. Sem sessionid: faz login (abre browser)
  return logarInstagram(ctx);
}

// ─── Helpers ──────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
function randomDelay(min = 2000, max = 5000): Promise<void> {
  return delay(min + Math.random() * (max - min));
}

/** "1,862" / "4,8 mil" / "1.234" → inteiro */
function parseIgNumber(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, '');
  const hasMil = s.includes('mil') || s.includes('k');
  const factor = hasMil ? 1000 : 1;
  let digits = s.replace(/[^\d.,]/g, '');
  if (/,\d{3}(?:[,.]|$)/.test(digits)) {
    digits = digits.replace(/,/g, '');          // US: "1,862" → "1862"
  } else {
    digits = digits.replace(/\./g, '').replace(',', '.'); // BR: "1.234" / "4,8"
  }
  const n = parseFloat(digits);
  return isNaN(n) ? null : Math.round(n * factor);
}

// Palavras-chave que indicam relação com arquiteto no contexto da legenda
const ARQ_KEYWORDS = [
  // Profissões
  'arquiteto', 'arquiteta', 'arq.', 'arquitetura',
  'designer de interiores', 'designer de ambientes',
  'design de interiores', 'interiores', 'designer',
  // Crédito de projeto — variações comuns em legendas de marcenarias
  'projetado por', 'projeto por', 'projeto de',
  'criado por', 'idealizado por', 'assinado por',
  'autoria de', 'autoria:', 'autor:',
  'parceria com', 'parceria:', 'parceria -',
  'parceria', 'collab', 'em colaboração',
  'projeto assinado',
  'assina o projeto', 'assina esse projeto', 'assina este projeto',
  'by arq', 'by @',
  // Hashtags de credito
  '#designdeinteriores', '#projetado', '#arqdeinteriores',
];

const ARQ_PERFIL_KEYWORDS = [
  'arquiteto', 'arquiteta', 'arq.', 'arq ', 'architecture',
  'designer de interiores', 'designer', 'design de interiores', 'designer interiores',
  'cau', 'projetista', 'projeto de interiores', 'interiores',
  'decorador', 'decoradora', 'decoração de interiores',
  'paisagista', 'urbanista', 'engenheira', 'engenheiro',
];

function legendaTemArquiteto(legenda: string): boolean {
  const l = legenda.toLowerCase();
  return ARQ_KEYWORDS.some(kw => l.includes(kw));
}

function extrairSnippetLegenda(legenda: string, maxLen = 300): string {
  // Encontra o trecho mais relevante com palavra-chave de arquiteto
  for (const kw of ARQ_KEYWORDS) {
    const idx = legenda.toLowerCase().indexOf(kw);
    if (idx >= 0) {
      const start = Math.max(0, idx - 60);
      const end   = Math.min(legenda.length, idx + maxLen);
      return legenda.slice(start, end).trim();
    }
  }
  return legenda.slice(0, maxLen);
}

function extrairMencoesHandle(texto: string): string[] {
  const matches = texto.match(/@([a-zA-Z0-9._]{2,30})/g) || [];
  return [...new Set(matches.map(m => m.slice(1).toLowerCase()))];
}

/**
 * Extrai o @handle mais provável do arquiteto numa legenda.
 * Estratégias em ordem de prioridade:
 *  1. Handle cujo próprio nome contém palavra de arquitetura (arq, design, interior…)
 *  2. Handle que aparece a ≤ 120 chars de uma keyword de arquitetura na legenda
 *  3. Handle que aparece após padrão explícito ("projeto de @", "by @", "assina: @")
 *  4. Fallback: primeiro handle da legenda
 */
function extrairHandleArquiteto(legenda: string): string | null {
  const todas = extrairMencoesHandle(legenda);
  if (todas.length === 0) return null;

  // 1 ─ Handle com keywords de arquitetura no próprio nome
  const ARQH = /arq|arquitet|architect|design|interior|decor|projetist|urbanist/i;
  const porNome = todas.find(h => ARQH.test(h));
  if (porNome) return porNome;

  // 2 ─ Handle mais próximo de uma keyword de arquitetura na legenda (janela de ±120 chars)
  const legLower = legenda.toLowerCase();
  for (const kw of ARQ_KEYWORDS) {
    const idx = legLower.indexOf(kw);
    if (idx < 0) continue;
    const start  = Math.max(0, idx - 120);
    const end    = Math.min(legenda.length, idx + 150);
    const janela = legenda.slice(start, end);
    const m      = janela.match(/@([a-zA-Z0-9._]{2,30})/);
    if (m) return m[1].toLowerCase();
  }

  // 3 ─ Padrão explícito de autoria — captura handle logo após crédito de projeto
  // Ex: "Projetado por: @raquel_facin" | "Projeto de @arquiteta" | "by @handle"
  const AUTORIA_RE = /(?:projetado\s+por|projeto\s+(?:de|por)|criado\s+por|idealizado\s+por|assinado\s+por|autoria\s*(?:de|:)|by\s*@?|assina(?:\s+o\s+projeto)?[:\s]+|parceria\s*(?:com|-|:)|collab[:\s]+)\s*:?\s*@([a-zA-Z0-9._]{2,30})/gi;
  let mAutoria: RegExpExecArray | null;
  while ((mAutoria = AUTORIA_RE.exec(legenda)) !== null) {
    if (mAutoria[1]) return mAutoria[1].toLowerCase();
  }

  // 4 ─ Fallback: primeiro handle
  return todas[0];
}

// ─── Garantir tabela ig_posts ─────────────────────────────────

async function garantirTabelaIgPosts(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ig_posts (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id        UUID NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
      post_shortcode    TEXT,
      post_url          TEXT,
      data_post         DATE,
      curtidas          INTEGER,
      comentarios       INTEGER,
      legenda           TEXT,
      tem_arquiteto     BOOLEAN DEFAULT FALSE,
      arquiteto_handle  TEXT,
      arquiteto_nome    TEXT,
      snippet_legenda   TEXT,
      coletado_em       TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(empresa_id, post_shortcode)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_igp_empresa ON ig_posts(empresa_id);
    CREATE INDEX IF NOT EXISTS idx_igp_arq ON ig_posts(tem_arquiteto) WHERE tem_arquiteto = TRUE;
  `);
  // Garante unique index em pessoas.instagram_url para o upsert de arquitetos
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pessoas_ig_url
    ON pessoas(instagram_url)
    WHERE instagram_url IS NOT NULL
  `);
}

// ─── Validação de handle ──────────────────────────────────────

function isHandleValido(handle: string): boolean {
  if (!handle) return false;
  if (handle.startsWith('&') || handle.startsWith('?') || handle.startsWith('#')) return false;
  if (!/^[a-zA-Z0-9._]{2,30}$/.test(handle)) return false;
  if (['hl', 'sl', 'tl', 'gl', 'ref', 'src', 'utm'].includes(handle.toLowerCase())) return false;
  return true;
}

// ─── Limpeza de razão social para busca ──────────────────────

const SUFIXOS_JURIDICOS = /\b(LTDA|LTDA\.?|L\.T\.D\.A\.?|ME|EPP|S\.?A\.?|SA|EIRELI|EI|SS|SLU|MICROEMPRESA|EMPRESA\s+INDIVIDUAL|INDUSTRIA|INDUSTRIAL|INDUSTRIAS|COMERCIO|COMERCIAL|COMERCIOS|SERVICOS|SERVICO|SOLUCOES|PRODUTOS|ARTEFATOS|FABRICACAO|FABRICACOES|DECORACOES|DECORACAO|MOVEIS|ESQUADRIAS|MADEIRAS|MADEREIRA|BENEFICIAMENTO|IMPORTACAO|EXPORTACAO|REPRESENTACAO|DISTRIBUIDORA|DISTRIBUIDORAS|PARTICIPACOES|EMPREENDIMENTOS|CONSTRUTORA|ENGENHARIA)\b\.?/gi;

// Keywords por segmento — usadas para validar candidatos e enriquecer a query
const KW_SEGMENTO: Record<string, string[]> = {
  marcenaria: ['marcen', 'moveis', 'móveis', 'planejad', 'sob medida', 'mdf', 'madeira', 'cozinha', 'closet', 'armario', 'armário', 'carpint', 'laminad'],
  arquiteto:  ['arquitet', 'architect', 'design', 'interior', 'decor', 'projetist', 'urbanist', 'cau'],
  industria:  ['industria', 'indústria', 'fabrica', 'fábrica', 'manufat', 'moveis', 'móveis', 'laminad', 'chapa', 'mdf'],
};

// Termo de enriquecimento adicionado à query quando o nome não contém keyword do setor
const ENRIQUECIMENTO_SEGMENTO: Record<string, string> = {
  marcenaria: 'Móveis',
  arquiteto:  'Arquitetura',
  industria:  'Móveis Indústria',
};

/**
 * Remove sufixos jurídicos e termos genéricos da razão social.
 * Se o nome limpo não contiver keyword do segmento, adiciona um termo de enriquecimento.
 * Ex: "BAREIA & BAREIA LTDA" (marcenaria) → "BAREIA BAREIA Móveis"
 */
function limparNomeParaBusca(razaoSocial: string, segmento?: string | null): string {
  let limpo = razaoSocial
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // remove acentos
    .replace(SUFIXOS_JURIDICOS, ' ')
    .replace(/[-_]/g, ' ')                   // hífen e underscore → espaço
    .replace(/[&/\\.,;:!@#$%*()[\]{}'"]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (limpo.length < 3) limpo = razaoSocial.normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

  // Se o nome limpo não contém keyword do segmento, enriquece a query
  const seg = (segmento || 'marcenaria').toLowerCase();
  const kws = KW_SEGMENTO[seg] ?? KW_SEGMENTO.marcenaria;
  const limpoLower = limpo.toLowerCase();
  const temKeyword = kws.some(kw => limpoLower.includes(kw));

  if (!temKeyword) {
    const extra = ENRIQUECIMENTO_SEGMENTO[seg] ?? 'Móveis';
    limpo = `${limpo} ${extra}`;
    console.log(`[ig-agent] 🔧 Query enriquecida: "${limpo}"`);
  }

  // Limita a 40 chars — consultas longas pioram os resultados no Instagram
  return limpo.slice(0, 40).trim();
}

// ─── 1. Buscar handle se não tiver ───────────────────────────

// Palavras-chave por segmento para validação de perfis do Instagram
// ─── Marcenaria / Móveis (segmento padrão) ───────────────────
const PALAVRAS_SETOR = [
  'marcenaria', 'marceneiro', 'marceneiros',
  'móveis', 'moveis', 'móvel', 'movel',
  'planejados', 'planejado', 'planejada', 'planejadas',
  'sob medida', 'sobmedida',
  'mdf', 'mdp', 'madeira', 'madeireiro',
  'carpintaria', 'carpinteiro',
  'cozinha planejada', 'cozinhas planejadas',
  'closet', 'guarda-roupa', 'guarda roupa', 'armário', 'armario',
  'home office', 'escritório planejado',
  'laminado', 'laminados', 'compensado',
  'ateliê de móveis', 'atelier de moveis',
  'fábrica de móveis', 'fabrica de moveis',
  'loja de móveis', 'loja de moveis',
  'interiores', 'decoração', 'decor', 'design de interiores',
];

// ─── Arquitetura / Design ────────────────────────────────────
const PALAVRAS_ARQUITETURA = [
  'arquiteto', 'arquiteta', 'arquitetura', 'arq.',
  'architecture', 'architect',
  'designer de interiores', 'design de interiores',
  'designer interiores', 'designer',
  'cau', 'projetista', 'projeto de interiores',
  'interiores', 'decorador', 'decoradora', 'decoração',
  'paisagista', 'urbanista', 'urbanismo',
  'engenheiro', 'engenheira', 'engenharia',
  'reforma', 'projeto residencial', 'projeto comercial',
];

// ─── Indústria Moveleira ─────────────────────────────────────
const PALAVRAS_INDUSTRIA = [
  'indústria', 'industria', 'industrial',
  'fabricante', 'fábrica', 'fabrica', 'manufatura',
  'produção', 'producao',
  'mdf', 'mdp', 'chapa', 'laminado', 'laminados',
  'compensado', 'aglomerado', 'melamina',
  'ferragem', 'ferragens', 'dobradiça',
  'móveis', 'moveis', 'planejados',
  'painel', 'painéis', 'paineis',
  'madeira', 'madeireiro',
];

/**
 * Calcula score de relevância de um perfil do Instagram para o segmento da empresa.
 * Retorna 0–100. Score >= 20 é considerado válido.
 *
 * @param segmento  'marcenaria' | 'arquiteto' | 'industria' | outro — define qual
 *                  conjunto de palavras-chave usar para validar o perfil.
 */
function scorePerfil(
  handle: string,
  nomeExibido: string | null,
  bio: string | null,
  nomeEmpresa: string,
  segmento?: string | null,
): { score: number; motivo: string } {
  const textoCompleto = [handle, nomeExibido || '', bio || '']
    .join(' ').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, ''); // remove acentos para comparar

  // Seleciona lista de palavras-chave conforme segmento da empresa
  const seg = (segmento || 'marcenaria').toLowerCase();
  const palavrasChave =
    seg === 'arquiteto'  ? PALAVRAS_ARQUITETURA :
    seg === 'industria'  ? PALAVRAS_INDUSTRIA   :
    PALAVRAS_SETOR;

  let score = 0;
  const motivos: string[] = [];

  // 1. Palavras-chave do segmento (peso alto)
  for (const kw of palavrasChave) {
    const kwNorm = kw.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (textoCompleto.includes(kwNorm)) {
      score += 30;
      motivos.push(`kw:${kw}`);
      break; // 1 match já é suficiente para pontuação máxima desse critério
    }
  }

  // 2. Nome da empresa aparece no handle ou nome exibido (similaridade)
  const nomeNorm = nomeEmpresa.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, '');

  // Palavras significativas do nome (>= 4 chars, ignora artigos e sufixos jurídicos)
  const stopWords = new Set(['ltda', 'eireli', 'epp', 'mei', 'de', 'da', 'do', 'dos', 'das', 'e', 'em', 'com', 'para', 'por']);
  const palavrasNome = nomeNorm.split(/\s+/).filter(w => w.length >= 4 && !stopWords.has(w));

  let matchNome = 0;
  for (const palavra of palavrasNome) {
    if (textoCompleto.includes(palavra)) matchNome++;
  }
  if (palavrasNome.length > 0 && matchNome > 0) {
    const pct = matchNome / palavrasNome.length;
    const bonus = Math.round(pct * 40);
    score += bonus;
    motivos.push(`nome:${matchNome}/${palavrasNome.length}`);
  }

  // 3. Penalidade: handles genéricos de páginas internacionais
  if (handle.length <= 4 && !palavrasNome.some(p => textoCompleto.includes(p))) {
    score -= 10;
  }

  // 4. Bônus segmento arquiteto: nome da empresa já contém palavras de arquitetura
  //    → se o perfil tem qualquer match de nome, é provável que seja correto
  if (seg === 'arquiteto' && matchNome > 0 && score < 20) {
    score = 20; // garante que não seja rejeitado só por falta de kw na bio
    motivos.push('seg-arq-boost');
  }

  return { score: Math.min(100, Math.max(0, score)), motivo: motivos.join(', ') || 'sem_match' };
}

// Segmentos de URL do Instagram que não são handles de perfil
const IG_PATH_SKIPLIST = new Set([
  'p', 'reel', 'reels', 'stories', 'explore', 'tv', 'accounts',
  'hashtag', 'about', 'directory', 'legal', 'privacy', 'help',
  'press', 'api', 'jobs', 'blog', 'lite', 'web', 'ar',
]);

/**
 * Extrai handles únicos de Instagram de um texto ou conjunto de hrefs,
 * ignorando caminhos que não são perfis (reels, p/, stories, etc.).
 */
function extrairHandlesDeTexto(texto: string, vistos: Set<string>, limite = 5): string[] {
  const pat = /instagram\.com\/([a-zA-Z0-9._]{2,30})\/?/gi;
  const encontrados: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = pat.exec(texto)) !== null) {
    const h = m[1].toLowerCase();
    if (!IG_PATH_SKIPLIST.has(h) && !vistos.has(h)) {
      vistos.add(h);
      encontrados.push(h);
      if (encontrados.length >= limite) break;
    }
  }
  return encontrados;
}

/**
 * Busca o @handle da empresa diretamente na busca interna do Instagram.
 * Usa o endpoint /web/search/topsearch/ via fetch dentro da página autenticada —
 * sem abrir nova aba, sem Google, sem CAPTCHA.
 *
 * Retorna o handle mais provável ou null se não encontrar.
 */
export async function buscarHandlePorNomeInstagram(
  ctx: BrowserContext,
  nome: string,
  segmento?: string | null,
  empresaId?: string | null,
): Promise<string | null> {
  const nomeLimpo = limparNomeParaBusca(nome, segmento);
  if (!nomeLimpo) return null;

  // Usa a página persistente do Instagram (já autenticada)
  const page = await getIgPage(ctx);

  try {
    // Garante que estamos no domínio instagram.com (cookies disponíveis)
    if (!page.url().startsWith('https://www.instagram.com')) {
      await page.goto('https://www.instagram.com/', {
        waitUntil: 'domcontentloaded', timeout: 15_000,
      });
      await randomDelay(1500, 2500);
    }

    console.log(`[ig-agent] 🔎 Buscando "@${nomeLimpo}" no Instagram Search...`);

    // Faz a busca usando o endpoint interno do Instagram dentro da sessão da página
    const resultado = await page.evaluate(async (q: string) => {
      try {
        const res = await fetch(
          `/web/search/topsearch/?query=${encodeURIComponent(q)}&context=blended&rank_token=0.${Math.floor(Math.random() * 9999999)}`,
          { headers: { 'X-Requested-With': 'XMLHttpRequest' } },
        );
        if (!res.ok) return null;
        return await res.json();
      } catch { return null; }
    }, nomeLimpo);

    if (!resultado) {
      console.log(`[ig-agent] "${nome}" → sem resposta do Instagram Search`);
      return null;
    }

    // Extrai usuários dos resultados
    type IgUser = { user: { username: string; full_name: string; follower_count?: number } };
    const usuarios: IgUser[] = resultado.users ?? [];

    if (usuarios.length === 0) {
      console.log(`[ig-agent] "${nome}" → nenhum perfil no Instagram Search`);
      return null;
    }

    // Keywords do segmento para validar candidatos
    const seg = (segmento || 'marcenaria').toLowerCase();
    const kwsSegmento = KW_SEGMENTO[seg] ?? KW_SEGMENTO.marcenaria;

    // Palavras-chave do nome limpo para pontuar candidatos
    const palavrasNome = nomeLimpo.toLowerCase().split(/\s+/).filter(p => p.length > 2);
    const skipSegments = new Set([
      'p', 'reel', 'reels', 'stories', 'explore', 'tv', 'accounts', 'hashtag',
    ]);

    let melhorHandle: string | null = null;
    let melhorPontos = -1;

    for (const { user } of usuarios) {
      const handle = user.username?.toLowerCase();
      if (!handle || skipSegments.has(handle) || !isHandleValido(handle)) continue;

      const handleNorm = handle.normalize('NFD').replace(/[̀-ͯ]/g, '');
      const nomeDisplay = (user.full_name || '').toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '');
      const textoCompleto = `${handleNorm} ${nomeDisplay}`;

      // ── Validação de segmento ────────────────────────────────
      // Se nenhuma keyword do setor está presente no handle ou no nome
      // do candidato, é quase certo que é um perfil do setor errado.
      const temKeywordSetor = kwsSegmento.some(kw => textoCompleto.includes(kw));
      if (!temKeywordSetor) {
        console.log(`[ig-agent] ✗ @${handle} (${user.full_name}) descartado — sem keyword do setor`);
        continue;
      }

      let pontos = 0;
      for (const palavra of palavrasNome) {
        if (handleNorm.includes(palavra)) pontos += 3;
        if (nomeDisplay.includes(palavra)) pontos += 2;
      }
      // Bônus por keyword de setor no handle (perfil muito específico)
      if (kwsSegmento.some(kw => handleNorm.includes(kw))) pontos += 2;

      console.log(
        `[ig-agent] ✓ @${handle} (${user.full_name}) — pontos: ${pontos}`,
      );

      if (pontos > melhorPontos) {
        melhorPontos = pontos;
        melhorHandle = handle;
      }
    }

    // Exige score mínimo de 3 — pelo menos uma palavra do nome deve aparecer
    // no handle (3 pts) ou duas no nome de exibição (4 pts).
    // Score ≤ 2 significa apenas bônus de keyword de setor, sem match real do nome.
    const SCORE_MINIMO = 3;

    if (melhorHandle && melhorPontos >= SCORE_MINIMO) {
      // ── Uniqueness: rejeita handle já vinculado a outra empresa ────────
      const { rows: jaUsado } = await pool.query(
        `SELECT empresa_id FROM presenca_digital
         WHERE instagram_handle = $1
           AND empresa_id <> $2
           AND instagram_handle IS NOT NULL`,
        [melhorHandle, empresaId ?? '00000000-0000-0000-0000-000000000000'],
      );
      if (jaUsado.length > 0) {
        console.warn(
          `[ig-agent] "${nome}" → @${melhorHandle} já está vinculado a outra empresa — descartado. Inserção manual necessária.`,
        );
        return null;
      }

      console.log(`[ig-agent] "${nome}" → melhor match: @${melhorHandle} (${melhorPontos} pts)`);
      return melhorHandle;
    }

    if (melhorHandle) {
      console.log(
        `[ig-agent] "${nome}" → @${melhorHandle} descartado (score ${melhorPontos} < mínimo ${SCORE_MINIMO}) — sem match de nome real`,
      );
    } else {
      console.log(`[ig-agent] "${nome}" → todos os candidatos descartados (sem keyword do setor)`);
    }
    return null;
  } catch (e) {
    console.warn(`[ig-agent] busca IG Search "${nome}" → erro: ${(e as Error).message}`);
    return null;
  }
  // ⚠️ NÃO fecha a página — é a persistente
}

export async function buscarHandlePorNome(
  ctx: BrowserContext,
  nome: string,
  cidade: string,
): Promise<string | null> {
  // Se o Google foi bloqueado por CAPTCHA persistente, não tenta até amanhã
  if (googleEstaBloqueado()) {
    console.log(`[ig-agent] ⏸ Google bloqueado — pulando busca para "${nome}"`);
    return null;
  }

  // Query: força resultados apenas do Instagram e inclui a cidade para filtrar
  // perfis de outros países ou com o mesmo nome de outra região.
  const cidadeParte = cidade ? ` "${cidade}"` : '';
  const q = encodeURIComponent(`"${nome}"${cidadeParte} site:instagram.com`);
  const searchUrl = `https://www.google.com/search?q=${q}&hl=pt-BR&gl=br&num=10`;

  // Reutiliza a página persistente de busca — sem abrir/fechar aba a cada empresa
  const page = await getSearchPage(ctx);
  try {
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await randomDelay(2000, 3500);

    // ── Tratamento de consent screen do Google ────────────────
    // Google às vezes exibe tela de consentimento antes dos resultados.
    const urlAtual = page.url();
    if (urlAtual.includes('consent.google') || urlAtual.includes('accounts.google')) {
      console.log(`[ig-agent] Google consent screen detectada — tentando aceitar`);
      try {
        // Botão "Aceitar tudo" em PT ou EN
        await page.click(
          'button[aria-label*="Aceitar"], button[aria-label*="Accept"], ' +
          'button:has-text("Aceitar tudo"), button:has-text("Accept all"), ' +
          'div[role="button"]:has-text("Aceitar")',
          { timeout: 5_000 },
        );
        await randomDelay(1500, 2500);
      } catch { /* sem consent screen — segue */ }
    }

    // ── Detecção de bloqueio / CAPTCHA do Google ─────────────
    {
      const finalUrl = page.url();
      const bodySnippet: string = await page.evaluate(
        () => document.body?.innerText?.slice(0, 600) || '',
      ).catch(() => '');

      const temCaptchaGoogle =
        finalUrl.includes('/sorry/') ||
        finalUrl.includes('recaptcha') ||
        bodySnippet.includes('unusual traffic') ||
        bodySnippet.includes('tráfego incomum') ||
        bodySnippet.includes('sistemas automatizados') ||
        bodySnippet.includes('I\'m not a robot') ||
        bodySnippet.includes('Não sou um robô');

      if (temCaptchaGoogle) {
        const aviso = `[ig-agent] 🔒 Google CAPTCHA para "${nome}" — resolva no browser. Aguardando até ${CAPTCHA_WAIT_MS / 60_000} min...`;
        console.warn(aviso);
        logBus.emit('log', { nivel: 'warn', msg: aviso });

        // Polling até o captcha sumir
        const inicioWait = Date.now();
        let resolvido = false;
        while (Date.now() - inicioWait < CAPTCHA_WAIT_MS) {
          await delay(CAPTCHA_POLL_MS);
          const u = page.url();
          const b = await page.evaluate(() => document.body?.innerText?.slice(0, 400) || '').catch(() => '');
          const aindaBloqueado =
            u.includes('/sorry/') || u.includes('recaptcha') ||
            b.includes('unusual traffic') || b.includes('tráfego incomum') ||
            b.includes('sistemas automatizados');
          if (!aindaBloqueado) {
            const ok = '[ig-agent] ✅ Google CAPTCHA resolvido — continuando busca...';
            console.log(ok);
            logBus.emit('log', { nivel: 'info', msg: ok });
            resolvido = true;
            break;
          }
        }

        if (!resolvido) {
          // CAPTCHA não resolvido: bloqueia Google por 24h e interrompe buscas
          bloquearGooglePorUmDia();
          _searchPage = null;
          return null;
        }

        // Resolvido: re-navega ao Google e continua extração normalmente
        await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await randomDelay(2000, 3500);
      }
    }

    const bodyText: string = await page.evaluate(
      () => document.body?.innerText || '',
    ).catch(() => '');

    // ── Extração: prioriza links <a href> (mais confiáveis no Google) ─
    const vistos = new Set<string>();
    const candidatos: string[] = [];

    // 1. Links href com instagram.com
    const hrefs: string[] = await page.$$eval(
      'a[href*="instagram.com"]',
      (els) => els.map((a) => (a as HTMLAnchorElement).href),
    ).catch(() => []);

    for (const href of hrefs) {
      const extras = extrairHandlesDeTexto(href, vistos, 5 - candidatos.length);
      candidatos.push(...extras);
      if (candidatos.length >= 5) break;
    }

    // 2. Texto corrido da página (fallback e complemento)
    if (candidatos.length < 5) {
      const extras = extrairHandlesDeTexto(bodyText, vistos, 5 - candidatos.length);
      candidatos.push(...extras);
    }

    if (candidatos.length === 0) {
      console.log(`[ig-agent] "${nome}" → nenhum handle encontrado via Google`);
      return null;
    }

    console.log(
      `[ig-agent] "${nome}" → ${candidatos.length} candidato(s) via Google: ` +
      candidatos.map(h => '@' + h).join(', '),
    );
    return candidatos[0];
  } catch (e) {
    console.warn(`[ig-agent] buscarHandle "${nome}" → erro: ${(e as Error).message}`);
    // Invalida a página persistente se ficou em estado ruim
    _searchPage = null;
    return null;
  }
  // ⚠️ NÃO fecha a página — é a persistente, será reutilizada na próxima busca
}


// ─── 2. Visitar perfil e extrair dados ───────────────────────

export async function visitarPerfil(
  ctx: BrowserContext,
  handle: string,
  pageOpt?: import('playwright').Page,
): Promise<IgPerfil | null> {
  // Reutiliza a página persistente se não foi passada uma específica
  const page = pageOpt ?? await getIgPage(ctx);
  const isOwned = !pageOpt; // só fecha se criou
  const perfil: IgPerfil = {
    handle,
    nomeExibido: null,
    bio: null,
    seguidores: null,
    seguindo: null,
    totalPosts: null,
    verificado: false,
    ultimaPostagem: null,
    siteUrl: null,
  };

  try {
    const url = `https://www.instagram.com/${handle}/`;
    console.log(`[ig-agent] @${handle} → visitando perfil: ${url}`);

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await randomDelay(3000, 5000);

    // Verifica captcha/challenge antes de prosseguir
    if (!await checarCaptchaAposNavegacao(page)) {
      return perfil; // retorna perfil vazio — empresa será pulada
    }

    // Detecta bloqueio / soft-wall via estaDeslogado (cobre login URL + "Cadastre-se")
    const currentUrl = page.url();
    const bodyText   = await page.evaluate(() => document.body?.innerText?.slice(0, 500) || '');
    const bloqueado  = estaDeslogado(currentUrl, bodyText);

    if (bloqueado) {
      console.warn(`[ig-agent] @${handle} → sessão bloqueada (soft-wall ou login required) — resetando login`);
      // Reseta o flag para forçar re-autenticação na próxima operação
      _loginGarantido = false;
    }

    // ── Estratégia 1: JSON embutido na página ─────────────────
    // Instagram injeta dados do perfil em scripts tipo application/json
    const jsonScripts = await page.$$eval(
      'script[type="application/json"]',
      (els) => els.map(el => el.textContent || '').filter(t => t.length > 100),
    );

    for (const script of jsonScripts) {
      try {
        // Extrai seguidores de padrões conhecidos no JSON
        const segMatch = script.match(/"edge_followed_by":\{"count":(\d+)\}/);
        if (segMatch) perfil.seguidores = parseInt(segMatch[1], 10);

        const segndoMatch = script.match(/"edge_follow":\{"count":(\d+)\}/);
        if (segndoMatch) perfil.seguindo = parseInt(segndoMatch[1], 10);

        const postsMatch = script.match(/"edge_owner_to_timeline_media":\{"count":(\d+)/);
        if (postsMatch) perfil.totalPosts = parseInt(postsMatch[1], 10);

        // ── full_name: busca próximo ao "username" do perfil-alvo ──
        // O JSON pode conter múltiplos full_name (viewer + profile).
        // Prioriza o que aparece perto de "username":"{handle}".
        const handleEsc = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nomeContexto =
          script.match(new RegExp(`"username":"${handleEsc}"[\\s\\S]{0,300}"full_name":"([^"]+)"`)) ||
          script.match(new RegExp(`"full_name":"([^"]+)"[\\s\\S]{0,300}"username":"${handleEsc}"`));
        if (nomeContexto) {
          perfil.nomeExibido = nomeContexto[1];
        } else {
          // Fallback: primeira ocorrência (pode ser viewer — será corrigido pelo body text)
          const nomeMatch = script.match(/"full_name":"([^"]+)"/);
          if (nomeMatch && !perfil.nomeExibido) perfil.nomeExibido = nomeMatch[1];
        }

        const bioMatch = script.match(/"biography":"([^"]*?)"/);
        if (bioMatch) perfil.bio = bioMatch[1].replace(/\\n/g, '\n');

        // Site externo do perfil (external_url no JSON do Instagram)
        const siteMatch = script.match(/"external_url":"([^"]+)"/);
        if (siteMatch && siteMatch[1]) {
          perfil.siteUrl = siteMatch[1].replace(/\\u[\dA-Fa-f]{4}/gi, c =>
            String.fromCharCode(parseInt(c.slice(2), 16)));
        }

        const verifMatch = script.match(/"is_verified":(true|false)/);
        if (verifMatch) perfil.verificado = verifMatch[1] === 'true';

        if (perfil.seguidores !== null) break; // achou o script certo
      } catch { continue; }
    }

    // ── Estratégia 2: innerText da página ────────────────────
    // Sempre executa (quando não bloqueado) para garantir que o nome exibido seja
    // extraído com âncora no handle — evita capturar o nome do viewer logado via JSON.
    if (!bloqueado) {
      const fullText = await page.evaluate(() => document.body.innerText);
      console.log(`[ig-agent] @${handle} → corpo (400 chars): ${fullText.slice(0, 400).replace(/\n/g, ' ')}`);

      // "1.862 seguidores" / "1,862 followers" / "1.8 mil seguidores"
      const segPats = [
        /(\d[\d.,]*(?:\s?mil|\s?k)?)\s*(?:seguidores|followers)/gi,
      ];
      for (const pat of segPats) {
        pat.lastIndex = 0;
        const m = pat.exec(fullText);
        if (m) {
          const numMatch = m[0].match(/^([\d.,]+(?:\s?mil|\s?k)?)/i);
          if (numMatch) {
            const n = parseIgNumber(numMatch[1]);
            // Aceita qualquer valor >= 0 — contas novas podem ter 1, 2, 4 seguidores
            if (n !== null && n >= 0) { perfil.seguidores = n; break; }
          }
        }
      }

      const segndoPat = /(\d[\d.,]*(?:\s?mil|\s?k)?)\s*(?:seguindo|following)/gi;
      segndoPat.lastIndex = 0;
      const sM = segndoPat.exec(fullText);
      if (sM) {
        const nm = sM[0].match(/^([\d.,]+(?:\s?mil|\s?k)?)/i);
        if (nm) { const n = parseIgNumber(nm[1]); if (n && n >= 0) perfil.seguindo = n; }
      }

      const postsPat = /(\d[\d.,]*(?:\s?mil|\s?k)?)\s*(?:publicações|posts)/gi;
      postsPat.lastIndex = 0;
      const pM = postsPat.exec(fullText);
      if (pM) {
        const nm = pM[0].match(/^([\d.,]+(?:\s?mil|\s?k)?)/i);
        if (nm) { const n = parseIgNumber(nm[1]); if (n && n >= 0) perfil.totalPosts = n; }
      }

      // ── Nome exibido via page title ──────────────────────────
      // Formato típico: "Grupo VJF (@grupovjf) • Instagram"
      const title = await page.title();
      const titleMatch = title.match(/^(.+?)\s*(?:\(@[^)]+\))?\s*[•·]/);
      if (titleMatch && !perfil.nomeExibido) perfil.nomeExibido = titleMatch[1].trim();

      // ── Nome exibido via body text (anchored no handle — confiável) ─
      // Formato: "{handle} {Nome Exibido} {N} posts…"
      // Sempre sobrescreve o nome do JSON porque o handle como âncora garante
      // que é o dado do perfil-alvo, não do viewer logado.
      {
        const handleEsc2 = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nomeBodyMatch = fullText.match(
          new RegExp(`(?:^|\\n)${handleEsc2}\\s+([^\\n0-9][^\\n]{2,120})(?=\\s*\\d)`, 'i'),
        );
        if (nomeBodyMatch) perfil.nomeExibido = nomeBodyMatch[1].trim().slice(0, 120);
      }

      // ── Expande bio truncada clicando em "mais" / "more" ────────
      // O Instagram trunca bios longas e esconde links após "... mais".
      // Tentamos múltiplos seletores para cobrir diferentes versões da UI.
      try {
        // Seletor 1: span ou div clicável com texto exatamente "mais" ou "more"
        const clicou = await page.evaluate(() => {
          const candidates = Array.from(
            document.querySelectorAll('span, div, button, a')
          ) as HTMLElement[];
          for (const el of candidates) {
            const txt = el.innerText?.trim();
            if (/^mais$|^more$/i.test(txt) && el.offsetParent !== null) {
              el.click();
              return true;
            }
          }
          return false;
        });

        if (clicou) {
          await randomDelay(600, 1000);
        } else {
          // Seletor 2: botão dentro da seção de bio (próximo a "Seguir")
          await page.click(
            'button:has-text("mais"), button:has-text("more"), ' +
            '[role="button"]:has-text("mais"), [role="button"]:has-text("more")',
          ).catch(() => {});
          await randomDelay(400, 700);
        }
      } catch { /* não crítico */ }

      // ── Bio via body text (após expandir) ────────────────────
      const fullTextAtualizado = await page.evaluate(() => document.body.innerText);

      if (!perfil.bio) {
        const bioBodyMatch = fullTextAtualizado.match(
          /(?:\d[\d.,]*(?:\s?mil|\s?k)?)\s*(?:seguindo|following)\s+([\s\S]{5,600}?)\s*(?:Seguir\b|Follow\b|Enviar mensagem|Send message)/i,
        );
        if (bioBodyMatch) perfil.bio = bioBodyMatch[1].trim().slice(0, 1000);
      }

      // ── Link externo do bio — captura URL do perfil (não do rodapé do IG) ─
      // O Instagram injeta links de infra (about.meta.com, instagram.com/legal, etc.)
      // na página. Precisamos filtrar apenas links externos reais do perfil.
      if (!perfil.siteUrl) {
        const skipDomains = [
          'instagram.com', 'facebook.com', 'google.com',
          'meta.com', 'about.meta', 'fb.com', 'threads.net',
          'apple.com', 'play.google', 'support.', 'help.',
        ];

        // 1. Links externos do perfil
        // Instagram envolve links externos em redirect: https://l.instagram.com/?u=URL_ENCODED
        // Precisamos decodificar esses redirects para obter o link real.
        const bioLinks: string[] = await page.evaluate((skip: string[]) => {
          const nav = document.querySelector('nav, footer, [role="navigation"]');
          const allLinks = Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[];
          const results: string[] = [];

          for (const a of allLinks) {
            let href = a.href;
            if (!href.startsWith('http')) continue;
            if (nav && nav.contains(a)) continue;

            // Decodifica redirect do Instagram (l.instagram.com/?u=...)
            if (href.includes('l.instagram.com') || href.includes('instagram.com/l/')) {
              try {
                const url = new URL(href);
                const real = url.searchParams.get('u') || url.searchParams.get('url');
                if (real) href = decodeURIComponent(real);
              } catch { continue; }
            }

            // Agora filtra domínios de infra (após decodificar o redirect)
            if (skip.some(d => href.includes(d))) continue;
            results.push(href);
          }
          return results;
        }, skipDomains).catch(() => [] as string[]);

        if (bioLinks.length > 0) perfil.siteUrl = bioLinks[0];

        // 2. URLs com https:// na bio (texto já extraído)
        if (!perfil.siteUrl && perfil.bio) {
          const m = perfil.bio.match(/https?:\/\/[^\s\n"<>(){}\[\]]{4,100}/);
          if (m) perfil.siteUrl = m[0].replace(/[.,;)]+$/, '');
        }

        // 3. URLs sem protocolo — www. ou domínio com TLD conhecido (ex: veem.com.br/links)
        if (!perfil.siteUrl && perfil.bio) {
          // Captura: www.site.com, site.com.br/path, site.com/path, site.net, etc.
          const mUrl = perfil.bio.match(
            /(?:www\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,60}[a-zA-Z0-9])?\.(?:com\.br|net\.br|org\.br|com|net|org|br|io|co|me|app|online|store|shop|digital|link|bio)[a-zA-Z0-9/._\-?=%&+#]*(?=$|\s|\n)/,
          );
          if (mUrl) {
            const raw = mUrl[0].replace(/[.,;)]+$/, '');
            perfil.siteUrl = raw.startsWith('http') ? raw : `https://${raw}`;
          }
        }
      }
    }

    // ── Estratégia 3: meta tags ───────────────────────────────
    if (perfil.seguidores === null) {
      const metaDesc = await page.$eval(
        'meta[name="description"], meta[property="og:description"]',
        (el) => el.getAttribute('content') || '',
      ).catch(() => '');

      // "1.8K Followers, 204 Following, 275 Posts"
      const segM = metaDesc.match(/(\d[\d.,]*[KkMm]?)\s*Followers/i);
      if (segM) perfil.seguidores = parseIgNumber(segM[1]);

      const segndoM = metaDesc.match(/(\d[\d.,]*[KkMm]?)\s*Following/i);
      if (segndoM) perfil.seguindo = parseIgNumber(segndoM[1]);

      const postsM = metaDesc.match(/(\d[\d.,]*[KkMm]?)\s*Posts/i);
      if (postsM) perfil.totalPosts = parseIgNumber(postsM[1]);

      // og:title: "username on Instagram: "bio excerpt""
      const ogTitle = await page.$eval(
        'meta[property="og:title"]',
        (el) => el.getAttribute('content') || '',
      ).catch(() => '');
      if (ogTitle && !perfil.nomeExibido) {
        const m = ogTitle.match(/^(.+?)\s*(?:\(@|on Instagram)/i);
        if (m) perfil.nomeExibido = m[1].trim();
      }
    }

    console.log(
      `[ig-agent] @${handle} → seguidores: ${perfil.seguidores} | ` +
      `posts: ${perfil.totalPosts} | nome: ${perfil.nomeExibido}`,
    );

    return perfil;
  } catch (e) {
    console.error(`[ig-agent] @${handle} → erro ao visitar perfil: ${(e as Error).message}`);
    // Se a página persistente ficou em estado ruim, invalida para recriar na próxima
    if (!pageOpt) _igPage = null;
    return perfil.seguidores !== null ? perfil : null;
  }
  // Não fecha — página persistente é reutilizada para a próxima operação
}

// ─── 3. Coletar posts (últimos N) ─────────────────────────────

/**
 * Visita o perfil e extrai shortcodes dos últimos N posts,
 * depois visita cada post para coletar curtidas, comentários e legenda.
 */
export async function coletarPosts(
  ctx: BrowserContext,
  handle: string,
  quantidade: number = 10,
  pageOpt?: import('playwright').Page,
): Promise<IgPost[]> {
  const posts: IgPost[] = [];
  // Reutiliza a página persistente — evita abrir/fechar abas repetidamente
  const page = pageOpt ?? await getIgPage(ctx);

  try {
    const profileUrl = `https://www.instagram.com/${handle}/`;
    // Só navega se não estiver já no perfil correto (economiza request)
    if (!page.url().startsWith(profileUrl)) {
      await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await randomDelay(3000, 5000);
      // Verifica captcha/challenge após navegação ao perfil
      if (!await checarCaptchaAposNavegacao(page)) {
        return posts; // retorna lista vazia — empresa será pulada
      }
    }

    // Detecta bloqueio
    const currentUrl = page.url();
    if (currentUrl.includes('/accounts/login') || currentUrl.includes('/challenge/')) {
      console.warn(`[ig-agent] @${handle} → posts bloqueados (login required)`);
      _igPage = null; // invalida página para recriar na próxima
      return posts;
    }

    // Aguarda o grid renderizar — aceita posts (/p/) OU reels (/reel/)
    await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]', { timeout: 10_000 }).catch(() => {
      console.warn(`[ig-agent] @${handle} → grid não encontrado dentro do timeout`);
    });

    // Rola a página 3× para forçar lazy-loading de mais posts
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => window.scrollBy(0, window.innerHeight * 3));
      await randomDelay(1200, 1800);
    }
    // Volta ao topo para garantir que todos os links estejam no DOM
    await page.evaluate(() => window.scrollTo(0, 0));
    await randomDelay(500, 800);

    // Extrai links de posts do grid com flag indicando se é fixado (pinned)
    // Posts fixados têm um ícone de thumbtack no container pai
    const postData: Array<{ shortcode: string; pinned: boolean }> = await page.$$eval(
      'a[href*="/p/"], a[href*="/reel/"]',
      (els) => {
        const seen = new Set<string>();
        return els
          .map(a => {
            const href = (a as HTMLAnchorElement).href;
            const m = href.match(/\/(p|reel)\/([A-Za-z0-9_-]+)\//);
            if (!m) return null;
            const shortcode = m[2];
            if (seen.has(shortcode)) return null;
            seen.add(shortcode);
            // Detecta post fixado: o container tem SVG de thumbtack ou atributo aria indicando pin
            const container = a.closest('div, article, li') as HTMLElement | null;
            const html = container?.innerHTML || '';
            const pinned = html.includes('M12 2C9.79') // viewBox do ícone de pin do Instagram
              || html.includes('pinned')
              || !!container?.querySelector('[aria-label*="fixad"], [aria-label*="pinned"]');
            return { shortcode, pinned };
          })
          .filter((x): x is { shortcode: string; pinned: boolean } => x !== null && /\/(p|reel)\/[A-Za-z0-9_-]{5,}\//.test(
            els.find(a => (a as HTMLAnchorElement).href.includes(x?.shortcode ?? ''))?.href || ''
          ));
      },
    );

    const shortcodes = postData.map(d => d.shortcode);
    const shortcodesPinned = new Set(postData.filter(d => d.pinned).map(d => d.shortcode));

    console.log(`[ig-agent] @${handle} → ${shortcodes.length} posts encontrados no grid`);

    const targets = shortcodes.slice(0, quantidade);

    for (const shortcode of targets) {
      const post = await coletarPost(page, shortcode);
      if (post) {
        if (shortcodesPinned.has(shortcode)) post.fixado = true;
        posts.push(post);
      }

      // Garante que continuamos no perfil (modal de reel pode navegar para /reel/SHORTCODE/)
      const currentUrl = page.url();
      if (!currentUrl.startsWith(profileUrl) && !currentUrl.includes(`/reel/`) && !currentUrl.includes(`/p/`)) {
        await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
        await randomDelay(2000, 3000);
      }

      await randomDelay(1500, 3000);
    }

    return posts;
  } catch (e) {
    console.error(`[ig-agent] @${handle} → erro ao coletar posts: ${(e as Error).message}`);
    if (!pageOpt) _igPage = null;
    return posts;
  }
  // Não fecha — página persistente
}

/**
 * Clica no thumbnail do post no grid e extrai dados do modal.
 *
 * Esta abordagem é muito mais robusta que navegar diretamente para /p/SHORTCODE/:
 *  - Não sofre com HTTP 403/404 (o Instagram bloqueia requisições diretas a posts)
 *  - Permanece na mesma página (profile grid) — comportamento idêntico a um usuário real
 *  - O modal é carregado via fetch interno, sem nova navegação
 */
async function coletarPost(page: Page, shortcode: string): Promise<IgPost | null> {
  const postUrl = `https://www.instagram.com/p/${shortcode}/`;

  const post: IgPost = {
    shortcode,
    url: postUrl,
    dataPost: null,
    curtidas: null,
    comentarios: null,
    legenda: null,
    temArquiteto: false,
    arquitetoHandle: null,
    arquitetoNome: null,
    snippetLegenda: null,
    marcadosNaFoto: [],
    softwaresMencionados: [],
  };

  try {
    // Localiza o thumbnail no grid — funciona para fotos (/p/) e reels (/reel/)
    const thumbnail = await page.$(`a[href*="/p/${shortcode}/"], a[href*="/reel/${shortcode}/"]`);
    if (!thumbnail) {
      console.warn(`[ig-agent] ${shortcode} → thumbnail não encontrado no grid — pulando`);
      return null;
    }

    await thumbnail.scrollIntoViewIfNeeded();
    await randomDelay(300, 600);
    await thumbnail.click();
    await randomDelay(1500, 2500);

    // Aguarda o modal abrir
    const modalSelector = 'div[role="dialog"] article, section[role="dialog"] article';
    const modal = await page.waitForSelector(modalSelector, { timeout: 8_000 }).catch(() => null);

    if (!modal) {
      console.warn(`[ig-agent] /p/${shortcode} → modal não abriu — pulando`);
      await page.keyboard.press('Escape').catch(() => {});
      await randomDelay(500, 800);
      return null;
    }

    // ── Marcações na foto (edge_media_to_tagged_user) ─────────
    // O Instagram embute o JSON do post em <script type="application/json">
    // dentro do modal. O campo edge_media_to_tagged_user lista os perfis
    // marcados diretamente na imagem — sinal de parceria muito mais forte
    // que uma simples menção em legenda.
    try {
      const jsonScripts = await page.$$eval(
        'script[type="application/json"]',
        els => els.map(el => el.textContent || '').filter(t => t.includes('tagged_user')),
      ).catch(() => [] as string[]);

      for (const raw of jsonScripts) {
        try {
          // Extrai todos os handles de tagged_user sem parsear o JSON inteiro
          const matches = raw.matchAll(/"username":"([^"]+)"[^}]{0,200}"full_name":"([^"]*)"/g);
          const seenHandles = new Set<string>();
          for (const m of matches) {
            const handle = m[1]?.toLowerCase();
            if (handle && !seenHandles.has(handle)) {
              seenHandles.add(handle);
              post.marcadosNaFoto.push({ handle, nomeCompleto: m[2] || null });
            }
          }
          if (post.marcadosNaFoto.length > 0) break;
        } catch { continue; }
      }

      if (post.marcadosNaFoto.length > 0) {
        console.log(
          `[ig-agent] /p/${shortcode} → ${post.marcadosNaFoto.length} marcado(s) na foto: ` +
          post.marcadosNaFoto.map(u => `@${u.handle}`).join(', '),
        );
        // Qualquer marcação na foto indica relação com arquiteto
        post.temArquiteto = true;
      }
    } catch { /* extração de tags não crítica */ }

    // ── Data ─────────────────────────────────────────────────
    const timeEl = await page.$('time[datetime]');
    if (timeEl) {
      const dt = await timeEl.getAttribute('datetime');
      if (dt) post.dataPost = dt.slice(0, 10); // "YYYY-MM-DD"
    }

    // ── Autores do post (collab) ──────────────────────────────
    // Posts em colaboração exibem "user1 e user2" no cabeçalho do modal.
    // Se um dos autores tiver "arquitetura/design/arq" no username, é parceria direta.
    try {
      const autorText: string = await page.evaluate(() => {
        const dialog = document.querySelector('div[role="dialog"]');
        if (!dialog) return '';
        // O cabeçalho do modal geralmente tem os autores nos primeiros elementos de link
        const links = Array.from(dialog.querySelectorAll('a[href]')) as HTMLAnchorElement[];
        return links.slice(0, 5).map(a => a.href + ' ' + (a.textContent || '')).join(' ');
      });
      // Verifica se algum co-autor tem username de arquiteto
      const coAutores = autorText.match(/@?([a-zA-Z0-9._]{2,30})/g) || [];
      for (const ca of coAutores) {
        const h = ca.replace('@', '').toLowerCase();
        if (ARQ_HANDLE_RE.test(h) && h !== 'instagram.com') {
          post.marcadosNaFoto.push({ handle: h, nomeCompleto: null });
          post.temArquiteto = true;
          console.log(`[ig-agent] /p/${shortcode} → co-autor arquiteto detectado: @${h}`);
        }
      }
    } catch { /* não crítico */ }

    // ── Expande caption truncada ("ver mais" no modal) ────────
    try {
      await page.evaluate(() => {
        const dialog = document.querySelector('div[role="dialog"]');
        if (!dialog) return;
        const btns = Array.from(dialog.querySelectorAll('span, button, div')) as HTMLElement[];
        for (const el of btns) {
          if (/^(?:mais|more|ver mais)$/i.test(el.innerText?.trim())) {
            el.click();
            break;
          }
        }
      });
      await randomDelay(400, 700);
    } catch { /* não crítico */ }

    // ── Legenda ──────────────────────────────────────────────
    // Coleta o innerText completo do modal para não perder nada após "ver mais"
    const dialogFullText: string = await page.evaluate(() => {
      const dialog = document.querySelector('div[role="dialog"]');
      return dialog ? (dialog as HTMLElement).innerText : '';
    }).catch(() => '');

    // Extrai o maior bloco de texto contínuo que parece ser a legenda
    const candidatos: string[] = await page.$$eval(
      'div[role="dialog"] article span, div[role="dialog"] article div > span',
      (els) => (els as HTMLElement[])
        .map(el => el.innerText?.trim() || '')
        .filter(t => t.length > 10),
    ).catch(() => []);

    if (candidatos.length > 0) {
      // Junta todos os candidatos para não perder partes após "ver mais"
      const textoCompleto = candidatos.join(' ');
      post.legenda = textoCompleto.slice(0, 2000);
    }

    // Fallback: regex no innerText completo do dialog
    if (!post.legenda && dialogFullText) {
      const legM = dialogFullText.match(/[\p{L}\p{N}][\s\S]{30,1500}?(?=\n\d|\n@|Curtir|Comentar|Responder)/u);
      if (legM) post.legenda = legM[0].trim().slice(0, 2000);
    }

    // Último fallback: usa o texto completo do dialog filtrado
    if (!post.legenda && dialogFullText.length > 20) {
      post.legenda = dialogFullText.slice(0, 2000);
    }

    // ── Curtidas / comentários ───────────────────────────────
    const dialogText: string = await page.evaluate(() => {
      const dialog = document.querySelector('div[role="dialog"]');
      return dialog ? (dialog as HTMLElement).innerText : '';
    });

    const curtM = dialogText.match(/(\d[\d.,]*)\s*curtidas?/i);
    if (curtM) post.curtidas = parseIgNumber(curtM[1]);

    const comM = dialogText.match(/(\d[\d.,]*)\s*comentários?/i);
    if (comM) post.comentarios = parseIgNumber(comM[1]);

    // ── Detecção de arquiteto ────────────────────────────────
    if (post.legenda && legendaTemArquiteto(post.legenda)) {
      post.temArquiteto = true;
      post.snippetLegenda = extrairSnippetLegenda(post.legenda);
      post.arquitetoHandle = extrairHandleArquiteto(post.legenda);
    }

    // ── Detecção de softwares do setor ───────────────────────
    const textoSoftware = [post.legenda || '', dialogFullText].join(' ');
    post.softwaresMencionados = detectarSoftwares(textoSoftware);
    if (post.softwaresMencionados.length > 0) {
      console.log(`[ig-agent] /p/${shortcode} → softwares: ${post.softwaresMencionados.join(', ')}`);
    }

    console.log(
      `[ig-agent] /p/${shortcode} → curtidas: ${post.curtidas} | ` +
      `comentários: ${post.comentarios} | arquiteto: ${post.temArquiteto}`,
    );

    // Fecha o modal
    await page.keyboard.press('Escape');
    await randomDelay(800, 1200);

    return post;
  } catch (e) {
    console.error(`[ig-agent] /p/${shortcode} → erro: ${(e as Error).message}`);
    await page.keyboard.press('Escape').catch(() => {});
    await randomDelay(500, 800);
    return null;
  }
}

// ─── 4. Analisar arquitetos (últimas 50 posts) ───────────────

/** Resultado da análise de arquitetos em posts */
export interface IgAnaliseArquitetos {
  /** Handles confirmados como arquitetos/designers pela bio do perfil */
  confirmados: IgArquiteto[];
  /**
   * Handles visitados mas não confirmados pela bio.
   * Ainda são indícios válidos (mencionados em contexto de parceria)
   * e devem ser salvos com confiança mais baixa.
   */
  visitadosNaoConfirmados: Array<{ handle: string; nome: string | null; snippetLegenda: string | null; postUrl: string | null }>;
}

/**
 * Dado um conjunto de posts, identifica os @handles mencionados em contexto
 * de arquitetura/parceria e tenta confirmar cada perfil.
 *
 * Retorna DOIS grupos:
 * - `confirmados`: bio do perfil contém palavras-chave de arquitetura → alta confiança
 * - `visitadosNaoConfirmados`: perfil visitado mas bio não confirmou → confiança média
 *   (a bio pode estar vazia ou o Instagram pode ter bloqueado a leitura)
 *
 * Handles presentes nas legendas mas NÃO visitados são tratados como indícios fracos
 * diretamente em `enriquecerInstagram`, sem passar por este método.
 */
export async function analisarArquitetos(
  ctx: BrowserContext,
  posts: IgPost[],
  empresaHandle?: string | null,
): Promise<IgAnaliseArquitetos> {
  const confirmados: IgArquiteto[] = [];
  const visitadosNaoConfirmados: IgAnaliseArquitetos['visitadosNaoConfirmados'] = [];
  const handleVisitados = new Set<string>();

  // Handle da própria empresa (normalizado) para evitar auto-referência
  const propioHandle = empresaHandle?.toLowerCase().replace(/^@/, '');

  const postsComArq = posts.filter(p => p.temArquiteto);
  console.log(`[ig-agent] Analisando ${postsComArq.length} posts com indício de arquiteto...`);

  // ── CAMADA 0: Marcações diretas na foto (parceria_confirmada imediata) ──
  // Mais confiável que menção em legenda — o arquiteto foi explicitamente
  // creditado na foto, sem ambiguidade. Não precisa visitar o perfil.
  for (const post of postsComArq) {
    for (const marcado of (post.marcadosNaFoto ?? [])) {
      const handle = marcado.handle.toLowerCase();
      if (propioHandle && handle === propioHandle) continue;
      if (handleVisitados.has(handle)) continue;
      handleVisitados.add(handle);

      confirmados.push({
        handle,
        nome: marcado.nomeCompleto,
        tipoRelacao: 'parceria_confirmada',
        snippetLegenda: post.snippetLegenda,
        postUrl: post.url,
      });
      console.log(`[ig-agent] 📸 Arquiteto marcado na foto: @${handle} (${marcado.nomeCompleto}) → parceria_confirmada`);
    }
  }

  for (const post of postsComArq) {
    if (!post.legenda) continue;

    // Extrai TODOS os @handles da legenda (não só o primeiro)
    const mencoes = extrairMencoesHandle(post.legenda);

    for (const handle of mencoes) {
      // Ignora o próprio handle da empresa (marcenaria não é arquiteta de si mesma)
      if (propioHandle && handle.toLowerCase() === propioHandle) continue;
      if (handleVisitados.has(handle)) continue;
      handleVisitados.add(handle);

      // Visita o perfil para tentar confirmar se é arquiteto/designer
      const bioInfo = await verificarPerfilArquiteto(ctx, handle);

      if (bioInfo.isArquiteto) {
        // Determina tipo de relação pela linguagem da legenda
        const leg = post.legenda.toLowerCase();
        let tipoRelacao = 'mencionado';
        if (leg.includes('parceria') || leg.includes('em collab') || leg.includes('em colaboração')) {
          tipoRelacao = 'collab';
        } else if (leg.includes('projeto assinado') || leg.includes('assina o projeto') || leg.includes('assina este')) {
          tipoRelacao = 'parceria';
        }

        confirmados.push({
          handle,
          nome: bioInfo.nome,
          tipoRelacao,
          snippetLegenda: post.snippetLegenda,
          postUrl: post.url,
        });

        console.log(`[ig-agent] ✅ Arquiteto confirmado: @${handle} (${bioInfo.nome}) — ${tipoRelacao}`);
      } else {
        // Perfil visitado mas bio não confirmou.
        // Preserva o handle para salvá-lo como indício com confiança moderada.
        visitadosNaoConfirmados.push({
          handle,
          nome: bioInfo.nome,
          snippetLegenda: post.snippetLegenda,
          postUrl: post.url,
        });
        console.log(`[ig-agent] ⚠️ @${handle} visitado — bio não confirmou arquiteto (salvo como indício)`);
      }

      await randomDelay(1500, 3000);
    }
  }

  return { confirmados, visitadosNaoConfirmados };
}

// Regex de heurística rápida por handle (sem abrir nenhuma página)
const ARQ_HANDLE_RE = /arq|arquitet|architect|design|interior|decor|projetist|urbanist|paisagist/i;

async function verificarPerfilArquiteto(
  ctx: BrowserContext,
  handle: string,
): Promise<{ isArquiteto: boolean; nome: string | null; bio: string | null }> {
  // ── Heurística imediata por handle (zero requests) ────────
  // Handles como @gabi_arq, @arquitetajoana, @designer_silva → confirmados sem visitar perfil
  if (ARQ_HANDLE_RE.test(handle)) {
    console.log(`[ig-agent] @${handle} → arquiteto por heurística de handle (sem visita)`);
    return { isArquiteto: true, nome: null, bio: null };
  }

  // ── Visita o perfil usando a PÁGINA PERSISTENTE ───────────
  // (evita o ciclo de abrir/fechar abas que a Meta detecta como bot)
  const page = await getIgPage(ctx);
  try {
    await page.goto(`https://www.instagram.com/${handle}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 15_000,
    });
    await randomDelay(1500, 2500);

    // Verifica captcha/challenge antes de continuar
    if (!await checarCaptchaAposNavegacao(page)) {
      _loginGarantido = false;
      return { isArquiteto: false, nome: null, bio: null };
    }

    if (page.url().includes('/accounts/login') || page.url().includes('/challenge/')) {
      console.warn(`[ig-agent] @${handle} → sessão bloqueada ao verificar perfil`);
      _loginGarantido = false;
      return { isArquiteto: false, nome: null, bio: null };
    }

    // ── Estratégia 1: JSON embutido — fonte mais confiável ───
    let bio = '';
    let nome: string | null = null;
    const jsonScripts = await page.$$eval(
      'script[type="application/json"]',
      els => els.map(el => el.textContent || '').filter(t => t.length > 50),
    ).catch(() => [] as string[]);

    for (const script of jsonScripts) {
      const bioMatch   = script.match(/"biography":"([^"]*?)"/);
      if (bioMatch) bio = bioMatch[1].replace(/\\n/g, ' ').replace(/\\u[\dA-F]{4}/gi, '');

      const nomeMatch  = script.match(/"full_name":"([^"]+)"/);
      if (nomeMatch) nome = nomeMatch[1];

      if (bio) break;
    }

    // ── Estratégia 2: og:description (frequentemente tem a bio) ─
    if (!bio) {
      bio = await page.$eval(
        'meta[property="og:description"]',
        el => el.getAttribute('content') || '',
      ).catch(() => '');
    }

    // ── Estratégia 3: texto da página (fallback) ─────────────
    if (!bio) {
      bio = await page.evaluate(
        () => document.body?.innerText?.slice(0, 600) || '',
      ).catch(() => '');
    }

    // Nome via og:title se não veio do JSON
    if (!nome) {
      const ogTitle = await page.$eval(
        'meta[property="og:title"]',
        el => el.getAttribute('content') || '',
      ).catch(() => '');
      if (ogTitle) nome = ogTitle.replace(/\s*(?:•\s*)?on Instagram.*$/i, '').trim() || null;
    }

    const bioNorm = bio.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const isArquiteto = ARQ_PERFIL_KEYWORDS.some(kw =>
      bioNorm.includes(kw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')),
    );

    console.log(
      `[ig-agent] @${handle} → bio: "${bio.slice(0, 80)}" | isArquiteto: ${isArquiteto}`,
    );
    return { isArquiteto, nome, bio: bio || null };
  } catch (e) {
    console.warn(`[ig-agent] @${handle} → erro ao verificar perfil: ${(e as Error).message}`);
    // Invalida a página persistente se ficou em estado ruim
    _igPage = null;
    return { isArquiteto: false, nome: null, bio: null };
  }
  // ⚠️ NÃO fecha a página — é a persistente, será reutilizada
}

// ─── 5. Salvar no banco ───────────────────────────────────────

/**
 * Marca a empresa como "já processada pelo agente Instagram" sem handle válido.
 * Evita que empresas cujo handle não foi encontrado (ou perfil rejeitado)
 * sejam re-buscadas desnecessariamente nos próximos lotes.
 *
 * arq_analisado = TRUE + instagram_handle NULL = "tentamos, não encontramos nada útil"
 */
async function marcarComoBuscado(empresaId: string, motivo: string): Promise<void> {
  try {
    await pool.query(`
      INSERT INTO presenca_digital (empresa_id, arq_analisado, coletado_em, agente_versao)
      VALUES ($1, TRUE, NOW(), 'ig-agent-v1')
      ON CONFLICT (empresa_id) DO UPDATE SET
        arq_analisado = TRUE,
        coletado_em   = NOW()
    `, [empresaId]);
    console.log(`[ig-agent] 📌 ${empresaId} marcado como buscado (${motivo})`);
  } catch (e) {
    console.warn(`[ig-agent] ⚠️ Falha ao marcar empresa como buscada: ${(e as Error).message}`);
  }
}

async function salvarPerfil(empresaId: string, perfil: IgPerfil): Promise<void> {
  await pool.query(`
    INSERT INTO presenca_digital (
      empresa_id, instagram_handle, ig_nome_exibido, ig_bio,
      ig_seguidores, ig_seguindo, ig_posts_total, ig_verificado,
      site_possui, site_url,
      coletado_em, agente_versao
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, NOW(), 'ig-agent-v1')
    ON CONFLICT (empresa_id) DO UPDATE SET
      instagram_handle  = COALESCE(presenca_digital.instagram_handle, EXCLUDED.instagram_handle),
      ig_nome_exibido   = COALESCE(EXCLUDED.ig_nome_exibido,  presenca_digital.ig_nome_exibido),
      ig_bio            = COALESCE(EXCLUDED.ig_bio,            presenca_digital.ig_bio),
      ig_seguidores     = COALESCE(EXCLUDED.ig_seguidores,     presenca_digital.ig_seguidores),
      ig_seguindo       = COALESCE(EXCLUDED.ig_seguindo,       presenca_digital.ig_seguindo),
      ig_posts_total    = COALESCE(EXCLUDED.ig_posts_total,    presenca_digital.ig_posts_total),
      ig_verificado     = EXCLUDED.ig_verificado OR presenca_digital.ig_verificado,
      site_possui       = COALESCE(EXCLUDED.site_possui,       presenca_digital.site_possui),
      site_url          = COALESCE(EXCLUDED.site_url,          presenca_digital.site_url),
      coletado_em       = NOW()
  `, [
    empresaId, perfil.handle, perfil.nomeExibido, perfil.bio,
    perfil.seguidores, perfil.seguindo, perfil.totalPosts, perfil.verificado,
    !!(perfil.siteUrl), perfil.siteUrl ?? null,
  ]);

  // Atualiza site_url na tabela empresas (aparece no perfil do Atlas)
  if (perfil.siteUrl) {
    await pool.query(
      `UPDATE empresas SET site_url = COALESCE(site_url, $1), atualizado_em = NOW() WHERE id = $2`,
      [perfil.siteUrl, empresaId],
    );

    // Extrai número do WhatsApp de links wa.me e salva no campo telefone (se vazio)
    // wa.me/+5577999367635 → +55 77 99936-7635
    const waMatch = perfil.siteUrl.match(/wa\.me\/(\+?[\d]{8,15})/);
    if (waMatch) {
      const raw = waMatch[1].replace(/\D/g, '');
      // Formata: 55 (DDI) + 2 (DDD) + 9 dígitos → (77) 99936-7635
      let tel = raw;
      if (raw.startsWith('55') && raw.length >= 12) {
        const ddd  = raw.slice(2, 4);
        const num  = raw.slice(4);
        tel = num.length === 9
          ? `(${ddd}) ${num.slice(0, 5)}-${num.slice(5)}`
          : `(${ddd}) ${num.slice(0, 4)}-${num.slice(4)}`;
      }
      await pool.query(
        `UPDATE empresas SET telefone = COALESCE(telefone, $1), atualizado_em = NOW() WHERE id = $2`,
        [tel, empresaId],
      );
      console.log(`[ig-agent] 📱 WhatsApp extraído do link: ${tel}`);
    }
  }
}

async function salvarMetricasPosts(empresaId: string, posts: IgPost[]): Promise<void> {
  if (posts.length === 0) return;

  // Calcula médias de engajamento dos posts coletados
  const postsComCurtidas = posts.filter(p => p.curtidas !== null);
  const mediaCurtidas = postsComCurtidas.length > 0
    ? postsComCurtidas.reduce((s, p) => s + (p.curtidas ?? 0), 0) / postsComCurtidas.length
    : null;

  const postsComComentarios = posts.filter(p => p.comentarios !== null);
  const mediaComentarios = postsComComentarios.length > 0
    ? postsComComentarios.reduce((s, p) => s + (p.comentarios ?? 0), 0) / postsComComentarios.length
    : null;

  // Engajamento = (curtidas + comentários) / seguidores * 100 (calculado depois no score)
  // Aqui salva média bruta de curtidas + comentários por post
  const engajamentoMedio = mediaCurtidas !== null
    ? parseFloat((mediaCurtidas + (mediaComentarios ?? 0)).toFixed(2))
    : null;

  // Data da última postagem real — exclui posts fixados (que podem ser antigos)
  // Se todos forem fixados, usa a data mais recente disponível como fallback
  const postsSemFix = posts.filter(p => p.dataPost && !p.fixado);
  const datasReais  = postsSemFix.map(p => p.dataPost as string).sort();
  const todasDatas  = posts.filter(p => p.dataPost).map(p => p.dataPost as string).sort();
  const ultimaPostagem = datasReais.length > 0
    ? datasReais[datasReais.length - 1]
    : (todasDatas.length > 0 ? todasDatas[todasDatas.length - 1] : null);
  if (postsSemFix.length < posts.filter(p => p.dataPost).length) {
    console.log(`[ig-agent] ⚠️ Posts fixados ignorados no cálculo de última postagem`);
  }

  await pool.query(`
    UPDATE presenca_digital SET
      ig_engajamento_medio = COALESCE($2, ig_engajamento_medio),
      ig_ultima_postagem   = COALESCE($3, ig_ultima_postagem),
      coletado_em          = NOW()
    WHERE empresa_id = $1
  `, [empresaId, engajamentoMedio, ultimaPostagem]);

  // Salva posts individuais
  for (const post of posts) {
    try {
      await pool.query(`
        INSERT INTO ig_posts (
          empresa_id, post_shortcode, post_url, data_post,
          curtidas, comentarios, legenda,
          tem_arquiteto, arquiteto_handle, snippet_legenda,
          coletado_em
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, NOW())
        ON CONFLICT (empresa_id, post_shortcode) DO UPDATE SET
          curtidas         = COALESCE(EXCLUDED.curtidas,         ig_posts.curtidas),
          comentarios      = COALESCE(EXCLUDED.comentarios,      ig_posts.comentarios),
          legenda          = COALESCE(EXCLUDED.legenda,          ig_posts.legenda),
          tem_arquiteto    = EXCLUDED.tem_arquiteto OR ig_posts.tem_arquiteto,
          arquiteto_handle = COALESCE(EXCLUDED.arquiteto_handle, ig_posts.arquiteto_handle),
          snippet_legenda  = COALESCE(EXCLUDED.snippet_legenda,  ig_posts.snippet_legenda),
          coletado_em      = NOW()
      `, [
        empresaId, post.shortcode, post.url, post.dataPost,
        post.curtidas, post.comentarios, post.legenda,
        post.temArquiteto, post.arquitetoHandle, post.snippetLegenda,
      ]);
    } catch { /* ignora duplicatas */ }
  }
}

async function salvarArquitetos(
  empresaId: string,
  arquitetos: IgArquiteto[],
): Promise<void> {
  if (arquitetos.length === 0) return;

  const tipoMap: Record<string, string> = {
    parceria:   'parceria_confirmada',
    collab:     'parceria_confirmada',
    mencionado: 'indicio',
  };

  // 1. Marca presenca_digital com handles confirmados e score alto
  await pool.query(`
    UPDATE presenca_digital SET
      arq_evidencia = TRUE,
      arq_handles   = $2,
      arq_snippet   = COALESCE($3, arq_snippet),
      arq_analisado = TRUE,
      arq_score     = GREATEST(COALESCE(arq_score, 0), $4),
      coletado_em   = NOW()
    WHERE empresa_id = $1
  `, [
    empresaId,
    arquitetos.map(a => a.handle),
    arquitetos[0].snippetLegenda ?? null,
    Math.min(100, arquitetos.length * 25),
  ]);

  // 2. Cria/atualiza pessoa + relacionamento para cada arquiteto confirmado
  for (const arq of arquitetos) {
    try {
      const tipo         = tipoMap[arq.tipoRelacao] ?? 'indicio';
      const intensidade  = tipo === 'parceria_confirmada' ? 8 : 4;
      await upsertPessoaRelacionamento(
        empresaId, arq.handle, arq.nome,
        'instagram', 80,
        tipo, intensidade,
        arq.snippetLegenda ? [arq.snippetLegenda] : null,
      );
      console.log(`[ig-agent] ✅ Arquiteto salvo: @${arq.handle} (${tipo})`);
    } catch (e) {
      console.warn(`[ig-agent] ⚠️ Erro ao salvar arquiteto @${arq.handle}: ${(e as Error).message}`);
    }
  }
}

/**
 * Garante que a pessoa (arquiteto) existe em `pessoas` e que o relacionamento
 * com a empresa existe em `relacionamentos`. Usado nos três níveis de confiança
 * do pipeline de detecção de arquitetos.
 *
 * @param fonte      'instagram' | 'ig-indicio' | 'ig-visitado'
 * @param confianca  0-100 (usado apenas no INSERT; não sobrescreve valor existente)
 * @param tipo       'parceria_confirmada' | 'indicio'
 * @param intensidade 1-10
 */
async function upsertPessoaRelacionamento(
  empresaId: string,
  igHandle: string,
  nome: string | null,
  fonte: string,
  confianca: number,
  tipo: string,
  intensidade: number,
  evidencias: string[] | null,
): Promise<void> {
  const igUrl = `https://www.instagram.com/${igHandle}/`;

  // Procura ou cria a pessoa
  let pessoaId: string | null = null;
  const { rows: ex } = await pool.query(
    `SELECT id FROM pessoas WHERE instagram_url = $1 AND deletado_em IS NULL LIMIT 1`, [igUrl],
  );
  if (ex[0]) {
    pessoaId = ex[0].id;
    // Atualiza o nome se ainda não tinha
    if (nome) {
      await pool.query(
        `UPDATE pessoas SET nome = COALESCE(nome, $2), atualizado_em = NOW() WHERE id = $1`,
        [pessoaId, nome],
      );
    }
  } else {
    const { rows: ins } = await pool.query(`
      INSERT INTO pessoas (tipo, nome, instagram_url, fonte, confianca, criado_em, atualizado_em)
      VALUES ('arquiteto', $1, $2, $3, $4, NOW(), NOW())
      RETURNING id
    `, [nome ?? igHandle, igUrl, fonte, confianca]);
    pessoaId = ins[0]?.id ?? null;
  }

  if (!pessoaId) return;

  // Cria ou atualiza o relacionamento
  await pool.query(`
    INSERT INTO relacionamentos (
      empresa_id, arquiteto_id, tipo, intensidade, evidencias,
      fonte, primeira_evidencia, ultima_evidencia, ativo
    )
    VALUES ($1, $2, $3, $4, $5, 'instagram', CURRENT_DATE, CURRENT_DATE, TRUE)
    ON CONFLICT (empresa_id, arquiteto_id) DO UPDATE SET
      tipo             = CASE
                           WHEN EXCLUDED.tipo = 'parceria_confirmada'
                           THEN 'parceria_confirmada'
                           ELSE relacionamentos.tipo
                         END,
      intensidade      = GREATEST(relacionamentos.intensidade, EXCLUDED.intensidade),
      evidencias       = CASE
                           WHEN $5 IS NOT NULL
                           THEN array_cat(relacionamentos.evidencias, EXCLUDED.evidencias)
                           ELSE relacionamentos.evidencias
                         END,
      ultima_evidencia = CURRENT_DATE,
      ativo            = TRUE
  `, [empresaId, pessoaId, tipo, intensidade, evidencias]);
}

async function marcarSemArquiteto(empresaId: string): Promise<void> {
  // Remove a condição arq_analisado para garantir que runs anteriores
  // com falso-positivo (arq_evidencia=TRUE) sejam corrigidos
  await pool.query(`
    UPDATE presenca_digital SET
      arq_evidencia = FALSE,
      arq_analisado = TRUE,
      arq_handles   = NULL,
      arq_score     = 0,
      coletado_em   = NOW()
    WHERE empresa_id = $1
  `, [empresaId]);
}

async function registrarTimeline(empresaId: string, descricao: string): Promise<void> {
  await pool.query(`
    INSERT INTO timeline_eventos (entidade_tipo, entidade_id, tipo, subtipo, descricao, origem, data_evento)
    VALUES ('empresa', $1, 'enriquecimento', 'instagram', $2, 'agente', NOW())
  `, [empresaId, descricao]);
}

// ─── 6. Orquestrador principal ────────────────────────────────

export interface IgDadosOpcoes {
  /** Visitar perfil e salvar: seguidores, seguindo, posts totais, bio, verificado, última postagem */
  coletarPerfil?: boolean;
  /** Coletar métricas de cada postagem: curtidas, comentários, legenda, data */
  coletarPostagens?: boolean;
  /** Analisar posts detectando menções/marcações de arquitetos */
  detectarArquitetos?: boolean;
  /** Pula busca no Google (usa apenas Instagram Search) — útil quando bloqueado por CAPTCHA */
  ignorarGoogle?: boolean;
}

export async function enriquecerInstagram(
  ctx: BrowserContext,
  empresa: { id: string; nome: string; cidade: string; segmento?: string | null; handle?: string | null },
  opcoes: { coletarPosts?: number; analisarArqPosts?: number } & IgDadosOpcoes = {},
): Promise<IgEnrichmentResult> {
  const {
    coletarPosts: qtdPosts = 10,
    analisarArqPosts: qtdArqPosts = 50,
    coletarPerfil      = true,
    coletarPostagens   = true,
    detectarArquitetos = true,
    ignorarGoogle      = false,
  } = opcoes;
  const erros: string[] = [];
  const result: IgEnrichmentResult = {
    empresaId: empresa.id,
    handle: null,
    perfil: null,
    posts: [],
    arquitetos: [],
    erros,
  };

  await garantirTabelaIgPosts();

  // 1. Resolver handle
  let handle = empresa.handle ?? null;
  if (!handle) {
    // Busca no banco primeiro
    const { rows } = await pool.query(
      `SELECT instagram_handle FROM presenca_digital WHERE empresa_id = $1 AND instagram_handle IS NOT NULL`,
      [empresa.id],
    );
    handle = rows[0]?.instagram_handle ?? null;
  }

  if (!handle) {
    // 1ª tentativa: busca interna do Instagram (sem Google, sem CAPTCHA)
    try {
      handle = await buscarHandlePorNomeInstagram(ctx, empresa.nome, empresa.segmento, empresa.id);
    } catch (e) {
      erros.push(`busca_ig_search: ${(e as Error).message}`);
    }
  }

  if (!handle && !ignorarGoogle) {
    // 2ª tentativa: Google (fallback — desative com "Ignorar busca no Google" quando bloqueado)
    try {
      handle = await buscarHandlePorNome(ctx, empresa.nome, empresa.cidade);
    } catch (e) {
      erros.push(`busca_google: ${(e as Error).message}`);
    }
  }

  if (!handle) {
    console.log(`[ig-agent] "${empresa.nome}" → handle não encontrado, pulando`);
    // Marca como buscada para não repetir em futuros lotes
    await marcarComoBuscado(empresa.id, 'handle_nao_encontrado');
    return result;
  }

  result.handle = handle;
  console.log(`[ig-agent] "${empresa.nome}" → processando @${handle}`);

  // Página persistente compartilhada para todas as operações desta empresa
  const igPage = await getIgPage(ctx);

  // 2. Perfil + validação de setor
  if (coletarPerfil) {
    try {
      result.perfil = await visitarPerfil(ctx, handle, igPage);
      if (result.perfil) {
        // Valida se o perfil corresponde ao segmento da empresa
        const { score, motivo } = scorePerfil(
          handle,
          result.perfil.nomeExibido,
          result.perfil.bio,
          empresa.nome,
          empresa.segmento,
        );
        console.log(`[ig-agent] "${empresa.nome}" @${handle} → score=${score} (${motivo})`);

        // Perfis com 0 posts têm bio vazia por natureza — bio escore baixo não significa
        // perfil errado. Se totalPosts = 0, salvamos os dados básicos (seguidores, handle)
        // mesmo sem score de bio suficiente.
        const zeroPosts = result.perfil.totalPosts === 0;

        if (score >= 20 || zeroPosts) {
          await salvarPerfil(empresa.id, result.perfil);
          if (zeroPosts && score < 20) {
            console.log(`[ig-agent] "${empresa.nome}" @${handle} → 0 posts, bio vazia — salvando dados básicos (seguidores: ${result.perfil.seguidores})`);
          }
        } else {
          console.warn(`[ig-agent] "${empresa.nome}" @${handle} → perfil rejeitado (score=${score} < 20) — possível perfil de outro país ou setor`);
          // Não salva handle incorreto — marca como buscada para não repetir
          await marcarComoBuscado(empresa.id, `perfil_rejeitado:score=${score}`);
          result.handle = null;
          handle = null as unknown as string;
        }
      }
    } catch (e) {
      erros.push(`perfil: ${(e as Error).message}`);
    }
    await randomDelay(3000, 5000);
  } else {
    console.log(`[ig-agent] "${empresa.nome}" @${handle} — perfil ignorado (flag desativada)`);
  }

  // Se perfil foi rejeitado, não coleta posts nem arquitetos
  if (!result.handle) return result;

  // 3. Coleta das últimas N postagens (reutiliza a mesma página — já está no perfil)
  // Pula se o perfil tem 0 posts — não há nada a coletar
  const totalPosts = result.perfil?.totalPosts ?? null;
  const semPostagens = totalPosts !== null && totalPosts === 0;

  if (semPostagens) {
    console.log(`[ig-agent] "${empresa.nome}" @${handle} → 0 posts — pulando coleta de postagens`);
    // Marca arq_analisado = TRUE para não re-processar, mas deixa evidência de que tem IG ativo sem posts
    await pool.query(`
      UPDATE presenca_digital SET arq_analisado = TRUE, coletado_em = NOW()
      WHERE empresa_id = $1
    `, [empresa.id]);
  } else if (coletarPostagens) {
    try {
      // Limita a 20 posts para análise de software + arquitetos (suficiente para ambos)
      const qtdParaAnalisar = Math.min(qtdArqPosts, 20);
      result.posts = await coletarPosts(ctx, handle, qtdParaAnalisar, igPage);
      if (result.posts.length > 0) {
        await salvarMetricasPosts(empresa.id, result.posts.slice(0, qtdPosts));
      }

      // ── Detecção de softwares nos posts coletados ───────────
      const softwaresDetectados = [...new Set(
        result.posts.flatMap(p => p.softwaresMencionados),
      )];
      if (softwaresDetectados.length > 0) {
        console.log(`[ig-agent] "${empresa.nome}" → softwares detectados: ${softwaresDetectados.join(', ')}`);
        for (const sw of softwaresDetectados) {
          const tagNome = `Software: ${sw}`;
          // Cria a tag se não existir e associa à empresa
          await pool.query(`
            WITH t AS (
              INSERT INTO tags (nome, cor, sistema)
              VALUES ($1, '#6366f1', TRUE)
              ON CONFLICT (nome) DO UPDATE SET nome = EXCLUDED.nome
              RETURNING id
            )
            INSERT INTO empresa_tags (empresa_id, tag_id, criado_por)
            SELECT $2, t.id, 'agente-ig'
            FROM t
            ON CONFLICT DO NOTHING
          `, [tagNome, empresa.id]);
        }
      }
    } catch (e) {
      erros.push(`posts: ${(e as Error).message}`);
    }
    await randomDelay(2000, 4000);
  } else {
    console.log(`[ig-agent] "${empresa.nome}" @${handle} — postagens ignoradas (flag desativada)`);
  }

  // 4. Detecção de arquitetos — pipeline de 3 camadas de confiança
  //
  //  Camada 1 (confiança alta):   bio do perfil confirmou keywords de arquitetura
  //  Camada 2 (confiança média):  perfil visitado mas bio não confirmou explicitamente
  //  Camada 3 (confiança baixa):  handle apenas mencionado na legenda, sem visita
  //
  // Todas as camadas criam entradas em `pessoas` + `relacionamentos` para alimentar
  // o grafo de rede marcenaria ↔ arquiteto.
  if (detectarArquitetos) {
    try {
      const analise = await analisarArquitetos(ctx, result.posts, handle);
      result.arquitetos = analise.confirmados;

      const postsComIndicio = result.posts.filter(p => p.temArquiteto);
      const snippets = postsComIndicio.map(p => p.snippetLegenda).filter(Boolean) as string[];

      // ── Camada 1: confirmados ───────────────────────────────
      if (analise.confirmados.length > 0) {
        await salvarArquitetos(empresa.id, analise.confirmados);
      }

      // ── Camada 2: visitados mas não confirmados ─────────────
      for (const visto of analise.visitadosNaoConfirmados) {
        try {
          await upsertPessoaRelacionamento(
            empresa.id, visto.handle, visto.nome,
            'ig-visitado', 40,
            'indicio', 3,
            visto.snippetLegenda ? [visto.snippetLegenda] : null,
          );
        } catch (e) {
          console.warn(`[ig-agent] ⚠️ Camada 2 @${visto.handle}: ${(e as Error).message}`);
        }
      }

      // ── Camada 3: handles apenas mencionados (não visitados) ─
      // Analisa postsComIndicio + varredura extra em TODOS os posts para handles
      // com padrão de arquiteto no próprio username (ex: @raquel_facin_arq).
      // Isso captura menções em posts cujo keywords da legenda não foram detectados.
      {
        // Conjunto de handles já tratados nas camadas 0, 1 e 2
        const jaProcessados = new Set<string>([
          ...analise.confirmados.map(a => a.handle),
          ...analise.visitadosNaoConfirmados.map(v => v.handle),
          ...postsComIndicio.flatMap(p => (p.marcadosNaFoto ?? []).map(m => m.handle)),
        ]);

        // C3-A: handles das legendas de posts JÁ flagados (temArquiteto = true)
        const handlesDePosts = [...new Set(
          postsComIndicio.flatMap(p =>
            p.legenda
              ? extrairMencoesHandle(p.legenda)
              : (p.arquitetoHandle ? [p.arquitetoHandle] : []),
          ),
        )];

        // C3-B: varredura em TODOS os posts — handles cujo username sugere arquiteto
        // (ex: @arq.fulana, @designinteriores.silva) mesmo sem keyword na legenda
        const handlesPorUsername = [...new Set(
          result.posts.flatMap(p =>
            p.legenda ? extrairMencoesHandle(p.legenda) : [],
          ),
        )].filter(h => ARQ_HANDLE_RE.test(h));

        const todosHandlesMencionados = [...new Set([...handlesDePosts, ...handlesPorUsername])];

        const naoVisitados = todosHandlesMencionados.filter(h =>
          !jaProcessados.has(h) &&
          h.toLowerCase() !== handle.toLowerCase(),
        );

        for (const igHandle of naoVisitados) {
          try {
            await upsertPessoaRelacionamento(
              empresa.id, igHandle, null,
              'ig-indicio', 25,
              'indicio', 2,
              snippets.length > 0 ? [snippets[0]] : null,
            );
          } catch (e) {
            console.warn(`[ig-agent] ⚠️ Camada 3 @${igHandle}: ${(e as Error).message}`);
          }
        }

        // Atualiza presenca_digital com o conjunto completo de handles
        // Inclui: marcados na foto (Camada 0) + visitados (C2) + mencionados (C3)
        const handlesMarcadosFoto = postsComIndicio.flatMap(p =>
          (p.marcadosNaFoto ?? []).map(m => m.handle),
        );
        const todosHandlesIndicio = [...new Set([
          ...handlesMarcadosFoto,
          ...analise.visitadosNaoConfirmados.map(v => v.handle),
          ...naoVisitados,
        ])];

        await pool.query(`
          UPDATE presenca_digital SET
            arq_evidencia = TRUE,
            arq_handles   = COALESCE($2, arq_handles),
            arq_snippet   = COALESCE($3, arq_snippet),
            arq_analisado = TRUE,
            arq_score     = GREATEST(COALESCE(arq_score, 0), $4),
            coletado_em   = NOW()
          WHERE empresa_id = $1
        `, [
          empresa.id,
          todosHandlesIndicio.length > 0 ? todosHandlesIndicio : null,
          snippets[0] ?? null,
          postsComIndicio.length * 10,
        ]);

        console.log(
          `[ig-agent] "${empresa.nome}" → arquitetos: ` +
          `✅ confirmados=${analise.confirmados.length} | ` +
          `🔍 visitados=${analise.visitadosNaoConfirmados.length} | ` +
          `💬 mencionados C3=${naoVisitados.length} (${handlesDePosts.length} por keyword + ${handlesPorUsername.length} por username)`,
        );

      } // fim bloco C3

      if (analise.confirmados.length === 0 && analise.visitadosNaoConfirmados.length === 0 && result.posts.length > 0) {
        // Nenhum post com indício E nenhum handle visitado → sem evidência
        await marcarSemArquiteto(empresa.id);
      }
    } catch (e) {
      erros.push(`arquitetos: ${(e as Error).message}`);
    }
  } else {
    console.log(`[ig-agent] "${empresa.nome}" @${handle} — detecção de arquitetos ignorada (flag desativada)`);
  }

  // 5. Timeline — sempre registra quando o perfil foi visitado com sucesso
  try {
    const partes: string[] = [];

    if (result.perfil?.seguidores != null) {
      partes.push(`${result.perfil.seguidores.toLocaleString('pt-BR')} seguidores`);
    }

    if (result.perfil?.totalPosts === 0) {
      partes.push('0 posts (conta sem publicações)');
    } else if (result.posts.length > 0) {
      partes.push(`${result.posts.length} posts analisados`);
    }

    if (result.arquitetos.length > 0) {
      partes.push(`${result.arquitetos.length} arquiteto(s) detectado(s)`);
    }

    // Garante ao menos uma entrada na timeline mesmo para perfis sem dados
    const descricao = partes.length > 0
      ? `Instagram @${handle}: ${partes.join(' · ')}`
      : `Instagram @${handle}: perfil visitado`;

    await registrarTimeline(empresa.id, descricao);
  } catch { /* não crítico */ }

  // 6. Recalcula o score com os dados recém-salvos
  try {
    const { calcularScore } = await import('../services/score.service.js');
    await calcularScore(empresa.id);
  } catch (e) {
    console.warn(`[ig-agent] ⚠️ Falha ao recalcular score de "${empresa.nome}": ${(e as Error).message}`);
  }

  return result;
}

// ─── 7. Login manual via rota API ────────────────────────────

/**
 * Abre o browser, carrega sessão existente ou realiza login.
 * Usado pela rota POST /instagram/login para configurar a sessão
 * antes de iniciar enriquecimentos.
 * Retorna { sucesso, mensagem }.
 */
/**
 * Retorna o estado atual de autenticação sem abrir nenhuma página.
 * Útil para depuração: checa sessionid nos cookies do contexto ativo.
 */
export async function statusLogin(): Promise<{
  logado: boolean;
  temContexto: boolean;
  temSessionId: boolean;
  sessionFile: string;
  sessionFileExiste: boolean;
}> {
  const temCtx = !!_ctx;
  let sid      = false;
  if (_ctx) {
    try {
      const cookies = await _ctx.cookies(); // sem filtro — sessionid pode estar em .instagram.com
      sid = cookies.some(c => c.name === 'sessionid' && c.domain.includes('instagram') && !!c.value);
    } catch { /* contexto fechado */ }
  }
  return {
    logado:          _loginGarantido && sid,
    temContexto:     temCtx,
    temSessionId:    sid,
    sessionFile:     SESSION_FILE,
    sessionFileExiste: sessaoExiste(),
  };
}

export async function abrirLoginInstagram(): Promise<{ sucesso: boolean; mensagem: string }> {
  // Reutiliza o contexto singleton (não fecha após login — mantém o browser aberto)
  _loginGarantido = false; // força re-verificação
  const ctx = await getContext();
  const logado = await garantirLogin(ctx);
  _loginGarantido = logado;
  if (logado) {
    return { sucesso: true, mensagem: 'Login no Instagram realizado com sucesso. Sessão salva. Browser permanece aberto.' };
  }
  return { sucesso: false, mensagem: 'Login não concluído. Verifique IG_USERNAME/IG_PASSWORD no .env ou faça login manual no browser que está aberto.' };
}

// ─── 8. Enriquecer empresa única ──────────────────────────────

export async function enriquecerInstagramUnica(
  empresa: { id: string; nome: string; cidade: string; segmento?: string | null; handle?: string | null },
  opcoes: { coletarPosts?: number; analisarArqPosts?: number } & IgDadosOpcoes = {},
): Promise<IgEnrichmentResult> {
  // Reutiliza o contexto persistente — NÃO fecha ao terminar
  const ctx = await getContext();
  if (!_loginGarantido) {
    const logado = await garantirLogin(ctx);
    _loginGarantido = logado;
    if (!logado) {
      console.warn('[ig-agent] ⚠️ Não foi possível autenticar no Instagram — chame POST /instagram/login primeiro');
    }
  }
  return await enriquecerInstagram(ctx, empresa, opcoes);
}

// ─── 8. Enriquecimento em lote ────────────────────────────────

export async function iniciarEnriquecimentoInstagramLote(opcoes: {
  lote?: number;
  apenasNaoAnalisados?: boolean;
  apenasHandleSemDados?: boolean;  // só empresas com handle mas sem dados coletados
  ignorarGoogle?: boolean;          // pula busca Google (use quando bloqueado por CAPTCHA)
  priorizarICP?: boolean;
  coletarPosts?: number;
  analisarArqPosts?: number;
  uf?: string;
  segmentos?: string[]; // ex: ['marcenaria','arquiteto','industria']
} & IgDadosOpcoes): Promise<void> {
  const {
    lote = 2,
    apenasNaoAnalisados = true,
    apenasHandleSemDados = false,
    ignorarGoogle = false,
    priorizarICP = false,
    coletarPosts: qtdPosts = 10,
    analisarArqPosts: qtdArq = 50,
    uf,
    segmentos,
    coletarPerfil      = true,
    coletarPostagens   = true,
    detectarArquitetos = true,
  } = opcoes;

  // Modo "completar dados": tem handle mas nunca visitou o perfil (ig_seguidores nulo)
  const whereClause = apenasHandleSemDados
    ? `AND EXISTS (
         SELECT 1 FROM presenca_digital pd
         WHERE pd.empresa_id = e.id
           AND pd.instagram_handle IS NOT NULL
           AND pd.ig_seguidores IS NULL
           AND (pd.arq_analisado IS NULL OR pd.arq_analisado = FALSE)
       )`
    : apenasNaoAnalisados
    ? `AND NOT EXISTS (
         -- Exclui empresas já totalmente processadas:
         --   arq_analisado = TRUE cobre 3 casos:
         --   1. Tem handle + analisada com sucesso
         --   2. Buscada mas handle não encontrado (marcarComoBuscado)
         --   3. Handle encontrado mas perfil rejeitado (marcarComoBuscado)
         SELECT 1 FROM presenca_digital pd
         WHERE pd.empresa_id = e.id
           AND pd.arq_analisado = TRUE
       )`
    : '';

  const ufClause = uf ? `AND e.uf = '${uf.toUpperCase().slice(0, 2)}'` : '';

  // Filtro por segmento — aceita somente valores conhecidos (evita injeção SQL)
  const SEGMENTOS_VALIDOS = new Set(['marcenaria', 'arquiteto', 'industria', 'outro']);
  const segFiltro = (segmentos ?? []).filter(s => SEGMENTOS_VALIDOS.has(s.toLowerCase()));
  const segClause = segFiltro.length > 0
    ? `AND e.segmento IN (${segFiltro.map(s => `'${s}'`).join(', ')})`
    : '';

  const orderBy = priorizarICP
    ? `ORDER BY (
        CASE WHEN e.porte IN ('ME','EPP') THEN 3 ELSE 0 END
        + CASE WHEN e.uf IN ('SP','SC','RS','PR','MG','RJ','ES','GO','MT','MS') THEN 2 ELSE 0 END
        + CASE WHEN e.icp_score >= 60 THEN 2 ELSE 0 END
       ) DESC, e.criado_em DESC`
    : `ORDER BY e.criado_em DESC`;

  const { rows } = await pool.query<{ id: string; nome: string; cidade: string; segmento: string; handle: string | null }>(`
    SELECT e.id,
           COALESCE(e.nome_fantasia, e.razao_social) AS nome,
           COALESCE(e.municipio, '') AS cidade,
           e.segmento,
           pd.instagram_handle AS handle
    FROM empresas e
    LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
    WHERE e.deletado_em IS NULL
      AND e.situacao_cadastral = 'ATIVA'
      ${whereClause}
      ${ufClause}
      ${segClause}
    ${orderBy}
  `);

  progressoIg.rodando = true;
  progressoIg.pararLote = false;
  progressoIg.total = rows.length;
  progressoIg.processados = 0;
  progressoIg.ok = 0;
  progressoIg.erros = 0;
  progressoIg.iniciadoEm = new Date();
  progressoIg.empresasComErro = []; // limpa erros do lote anterior

  console.log(`[ig-agent] 🔍 ${rows.length} empresa(s) para enriquecer via Instagram | lotes de ${lote}${uf ? ` | UF: ${uf}` : ''}`);

  (async () => {
    let foiParado = false;
    try {
      // Reutiliza o contexto persistente — NÃO cria nem fecha contexto aqui
      const ctx = await getContext();

      if (!_loginGarantido) {
        const logado = await garantirLogin(ctx);
        _loginGarantido = logado;
        if (!logado) {
          console.warn('[ig-agent] ⚠️ Login não confirmado — chame POST /instagram/login antes de iniciar o lote');
        }
      }

      for (let i = 0; i < rows.length; i += lote) {
        // ── Verifica se foi solicitado parar ──────────────────
        if (progressoIg.pararLote) {
          foiParado = true;
          console.log('[ig-agent] 🛑 Lote interrompido pelo usuário.');
          break;
        }

        const batch = rows.slice(i, i + lote);
        for (const emp of batch) {
          if (progressoIg.pararLote) { foiParado = true; break; }
          let erroMsg: string | undefined;
          let handleEncontrado: string | null = null;
          try {
            const res = await enriquecerInstagram(ctx, emp, {
              coletarPosts: qtdPosts,
              analisarArqPosts: qtdArq,
              coletarPerfil,
              coletarPostagens,
              detectarArquitetos,
              ignorarGoogle,
            });
            handleEncontrado = res.handle;
            progressoIg.ok++;
          } catch (e) {
            erroMsg = (e as Error).message;
            progressoIg.erros++;
            progressoIg.empresasComErro.push({ id: emp.id, nome: emp.nome, cidade: emp.cidade, handle: emp.handle ?? null, erro: erroMsg });
            console.warn(`[ig-agent] ✗ ${emp.nome}: ${erroMsg}`);
          } finally {
            progressoIg.processados++;
            // Rolling buffer das últimas 100 empresas
            progressoIg.ultimasEmpresas.unshift({ nome: emp.nome, handle: handleEncontrado, ok: !erroMsg, erro: erroMsg, ts: new Date() });
            if (progressoIg.ultimasEmpresas.length > 100) progressoIg.ultimasEmpresas.length = 100;
          }
          // Pausa maior entre empresas (Instagram é mais sensível)
          if (!progressoIg.pararLote) await randomDelay(10_000, 20_000);
        }
        if (foiParado) break;

        const pct = ((progressoIg.processados / progressoIg.total) * 100).toFixed(0);
        console.log(
          `[ig-agent] ${pct}% — ${progressoIg.processados}/${progressoIg.total} | ✓${progressoIg.ok} ✗${progressoIg.erros}`,
        );

        if (i + lote < rows.length && !progressoIg.pararLote) await randomDelay(15_000, 30_000);
      }
    } catch (e) {
      console.error(`[ig-agent] ❌ Erro fatal no lote: ${(e as Error).message}`);
    } finally {
      // Registra no histórico (últimos 20)
      if (progressoIg.iniciadoEm) {
        progressoIg.historico.unshift({
          iniciadoEm:   progressoIg.iniciadoEm,
          finalizadoEm: new Date(),
          total:        progressoIg.total,
          ok:           progressoIg.ok,
          erros:        progressoIg.erros,
          parado:       foiParado,
        });
        if (progressoIg.historico.length > 20) progressoIg.historico.length = 20;
      }
      // NÃO fecha o contexto — browser permanece aberto para próximas operações
      progressoIg.rodando = false;
      progressoIg.pararLote = false;
      const msg = `[ig-agent] ${foiParado ? '🛑 Lote parado' : '✅ Lote concluído'} — ✓${progressoIg.ok} ✗${progressoIg.erros}`;
      console.log(msg);
      // Emite evento de conclusão para notificação no dashboard
      logBus.emit('agent-complete', { agente: 'instagram', ok: progressoIg.ok, erros: progressoIg.erros, parado: foiParado });
    }
  })();
}

/**
 * Reprocessa apenas as empresas que falharam no último lote.
 */
export async function reprocessarErrosIg(opcoes: { coletarPosts?: number; analisarArqPosts?: number } & IgDadosOpcoes = {}): Promise<void> {
  if (progressoIg.rodando) throw new Error('Enriquecimento Instagram já em andamento.');
  const falhas = [...progressoIg.empresasComErro];
  if (falhas.length === 0) throw new Error('Nenhuma empresa com erro para reprocessar.');

  progressoIg.rodando = true;
  progressoIg.pararLote = false;
  progressoIg.total = falhas.length;
  progressoIg.processados = 0;
  progressoIg.ok = 0;
  progressoIg.erros = 0;
  progressoIg.iniciadoEm = new Date();
  progressoIg.empresasComErro = [];

  const {
    coletarPosts: qtdPosts = 10,
    analisarArqPosts: qtdArq = 50,
    coletarPerfil = true, coletarPostagens = true, detectarArquitetos = true,
  } = opcoes;

  console.log(`[ig-agent] 🔄 Reprocessando ${falhas.length} empresa(s) com erro`);

  (async () => {
    let foiParado = false;
    try {
      const ctx = await getContext();
      if (!_loginGarantido) {
        _loginGarantido = await garantirLogin(ctx);
      }
      for (const emp of falhas) {
        if (progressoIg.pararLote) { foiParado = true; break; }
        let erroMsg: string | undefined;
        let handleEncontrado: string | null = null;
        try {
          const res = await enriquecerInstagram(ctx, emp, { coletarPosts: qtdPosts, analisarArqPosts: qtdArq, coletarPerfil, coletarPostagens, detectarArquitetos });
          handleEncontrado = res.handle;
          progressoIg.ok++;
        } catch (e) {
          erroMsg = (e as Error).message;
          progressoIg.erros++;
          progressoIg.empresasComErro.push({ ...emp, erro: erroMsg });
          console.warn(`[ig-agent] ✗ ${emp.nome}: ${erroMsg}`);
        } finally {
          progressoIg.processados++;
          progressoIg.ultimasEmpresas.unshift({ nome: emp.nome, handle: handleEncontrado, ok: !erroMsg, erro: erroMsg, ts: new Date() });
          if (progressoIg.ultimasEmpresas.length > 100) progressoIg.ultimasEmpresas.length = 100;
        }
        if (!progressoIg.pararLote) await randomDelay(10_000, 20_000);
      }
    } catch (e) {
      console.error(`[ig-agent] ❌ Erro no reprocessamento: ${(e as Error).message}`);
    } finally {
      if (progressoIg.iniciadoEm) {
        progressoIg.historico.unshift({ iniciadoEm: progressoIg.iniciadoEm, finalizadoEm: new Date(), total: progressoIg.total, ok: progressoIg.ok, erros: progressoIg.erros, parado: foiParado });
        if (progressoIg.historico.length > 20) progressoIg.historico.length = 20;
      }
      progressoIg.rodando = false;
      progressoIg.pararLote = false;
      console.log(`[ig-agent] 🔄 Reprocessamento concluído — ✓${progressoIg.ok} ✗${progressoIg.erros}`);
      logBus.emit('agent-complete', { agente: 'instagram', ok: progressoIg.ok, erros: progressoIg.erros, parado: foiParado });
    }
  })();
}
