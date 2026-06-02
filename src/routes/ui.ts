/**
 * GABSTER ATLAS — Dashboard Visual
 *
 * Rotas:
 *   GET  /                     → redireciona para /dashboard
 *   GET  /dashboard            → HTML do painel de controle
 *   GET  /dashboard/events     → SSE stream de logs em tempo real
 *   GET  /dashboard/state      → JSON com estado atual dos agentes (inclui histórico)
 */

import type { FastifyPluginAsync } from 'fastify';
import { getLogBuffer, logBus, type LogEntry } from '../services/log-stream.service.js';
import { progressoIg, statusLogin }             from '../agents/instagram-agent.js';
import { progresso as progressoGoogle }          from '../agents/google-enrichment.agent.js';
import { pool }                                  from '../db/index.js';

// ─── HTML do dashboard ────────────────────────────────────────
function buildDashboardHtml(): string {
  return /* html */`<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Gabster Atlas — Painel</title>
<style>
:root {
  --bg:      #0f0f1a;
  --surface: #1a1a2e;
  --border:  #2a2a40;
  --yellow:  #f5ff3c;
  --orange:  #e8651a;
  --green:   #3ddc84;
  --red:     #ff4d4d;
  --blue:    #4dabf7;
  --text:    #e8e8f0;
  --muted:   #7070a0;
  --radius:  10px;
  --font:    'Inter', system-ui, sans-serif;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body { background: var(--bg); color: var(--text); font-family: var(--font); font-size: 14px; min-height: 100vh; }

/* ── Layout ── */
.app { display: grid; grid-template-rows: 56px 1fr; height: 100vh; overflow: hidden; }
.topbar { background: var(--surface); border-bottom: 1px solid var(--border); display: flex; align-items: center; padding: 0 20px; gap: 16px; }
.topbar .logo { font-size: 18px; font-weight: 800; letter-spacing: -0.5px; color: var(--yellow); }
.topbar .logo span { color: var(--text); }
.topbar .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
.topbar .dot.ok { background: var(--green); box-shadow: 0 0 8px var(--green); }
.topbar .server-label { color: var(--muted); font-size: 12px; }
.topbar .spacer { flex: 1; }
.topbar .ts { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }

.main { display: grid; grid-template-columns: 380px 1fr; overflow: hidden; }
.left  { display: flex; flex-direction: column; gap: 0; border-right: 1px solid var(--border); overflow-y: auto; }
.right { display: flex; flex-direction: column; overflow: hidden; }

/* ── Cards ── */
.card { border-bottom: 1px solid var(--border); padding: 18px 20px; }
.card-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: var(--muted); margin-bottom: 14px; }

/* ── Stats row ── */
.stats-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px; }
.stat-box { background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; text-align: center; }
.stat-box .val { font-size: 22px; font-weight: 800; color: var(--yellow); font-variant-numeric: tabular-nums; }
.stat-box .lbl { font-size: 10px; color: var(--muted); margin-top: 4px; text-transform: uppercase; letter-spacing: 0.5px; }

/* ── Agent card ── */
.agent-header { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
.agent-icon { width: 34px; height: 34px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 16px; }
.agent-icon.ig  { background: linear-gradient(135deg, #e1306c, #833ab4); }
.agent-icon.gg  { background: linear-gradient(135deg, #4285F4, #34a853); }
.agent-name { font-weight: 700; font-size: 14px; }
.agent-status { font-size: 11px; color: var(--muted); margin-top: 2px; }
.agent-status.running { color: var(--green); }
.agent-status.stopped { color: var(--orange); }

.progress-wrap { background: var(--bg); border-radius: 6px; overflow: hidden; height: 6px; margin-bottom: 10px; }
.progress-bar  { height: 100%; background: linear-gradient(90deg, var(--yellow), var(--orange)); transition: width 0.5s ease; border-radius: 6px; }

.progress-meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 14px; }
.progress-meta .ok    { color: var(--green); }
.progress-meta .erros { color: var(--red); }

.agent-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }

/* ── Buttons ── */
.btn { border: none; border-radius: 8px; padding: 9px 14px; font-size: 12px; font-weight: 700; cursor: pointer; transition: opacity 0.15s, transform 0.1s; letter-spacing: 0.3px; }
.btn:hover   { opacity: 0.85; transform: translateY(-1px); }
.btn:active  { transform: translateY(0); }
.btn:disabled { opacity: 0.35; cursor: not-allowed; transform: none; }
.btn-primary { background: var(--yellow); color: #0f0f1a; }
.btn-danger  { background: #ff4d4d22; color: var(--red); border: 1px solid var(--red); }
.btn-outline { background: transparent; color: var(--text); border: 1px solid var(--border); }
.btn-ig      { background: linear-gradient(135deg, #e1306c, #833ab4); color: #fff; }

/* ── Instagram login ── */
.ig-status-row { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
.ig-pill { padding: 4px 12px; border-radius: 100px; font-size: 11px; font-weight: 700; }
.ig-pill.ok  { background: #3ddc8422; color: var(--green); border: 1px solid var(--green); }
.ig-pill.off { background: #ff4d4d22; color: var(--red);   border: 1px solid var(--red); }
.ig-detail { font-size: 11px; color: var(--muted); }
#ig-login-msg { font-size: 11px; margin-top: 10px; min-height: 16px; color: var(--muted); }
#ig-login-msg.ok    { color: var(--green); }
#ig-login-msg.error { color: var(--red); }

/* ── Histórico ── */
.history-list { margin-top: 14px; display: flex; flex-direction: column; gap: 6px; }
.history-item { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; display: flex; align-items: center; gap: 10px; font-size: 11px; }
.history-item .h-date { color: var(--muted); flex-shrink: 0; }
.history-item .h-stat { margin-left: auto; display: flex; gap: 8px; }
.history-item .h-ok   { color: var(--green); }
.history-item .h-err  { color: var(--red); }
.history-item .h-stop { color: var(--orange); font-size: 10px; }
.history-label { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.5px; margin-top: 14px; margin-bottom: 6px; }

/* ── Logs ── */
.logs-header { display: flex; align-items: center; gap: 10px; padding: 14px 20px 10px; border-bottom: 1px solid var(--border); background: var(--surface); }
.logs-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: var(--muted); flex: 1; }
.logs-actions { display: flex; gap: 8px; align-items: center; }
.badge { padding: 3px 9px; border-radius: 100px; font-size: 10px; font-weight: 700; }
.badge-green { background: #3ddc8422; color: var(--green); }
.badge-ssec  { background: #4dabf722; color: var(--blue); }

.logs-wrap { flex: 1; overflow-y: auto; padding: 10px 20px; font-family: 'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace; font-size: 12px; line-height: 1.65; }
.log-entry { display: flex; gap: 12px; padding: 2px 0; border-bottom: 1px solid #ffffff06; }
.log-entry:last-child { border-bottom: none; }
.log-ts   { color: #444466; min-width: 80px; flex-shrink: 0; font-size: 10px; padding-top: 2px; }
.log-text { flex: 1; white-space: pre-wrap; word-break: break-all; }
.log-entry.log   .log-text { color: var(--text); }
.log-entry.info  .log-text { color: var(--blue); }
.log-entry.warn  .log-text { color: #ffd060; }
.log-entry.error .log-text { color: var(--red); }
.log-entry.warn  .log-ts { color: #886600; }
.log-entry.error .log-ts { color: #660000; }

/* ── Modal ── */
.modal-overlay { position: fixed; inset: 0; background: #000a; display: flex; align-items: center; justify-content: center; z-index: 100; }
.modal-overlay.hidden { display: none; }
.modal { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 24px; width: 420px; max-width: 94vw; }
.modal-title { font-size: 15px; font-weight: 800; margin-bottom: 20px; }
.modal-title span { color: var(--yellow); }
.form-row { margin-bottom: 14px; }
.form-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px; display: block; }
.form-input { width: 100%; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 9px 12px; color: var(--text); font-size: 13px; outline: none; }
.form-input:focus { border-color: var(--yellow); }
.form-range { width: 100%; accent-color: var(--yellow); }
.form-check { display: flex; align-items: center; gap: 10px; font-size: 13px; cursor: pointer; }
.form-check input { accent-color: var(--yellow); width: 15px; height: 15px; cursor: pointer; }
.form-row-range { display: flex; align-items: center; gap: 10px; }
.range-val { font-size: 13px; font-weight: 700; color: var(--yellow); min-width: 28px; text-align: right; font-variant-numeric: tabular-nums; }
.modal-footer { display: flex; gap: 10px; margin-top: 22px; }
.modal-footer .btn { flex: 1; padding: 11px; font-size: 13px; }
.modal-section { border-top: 1px solid var(--border); padding-top: 14px; margin-top: 14px; }
.modal-section-title { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px; }

/* ── Dados a coletar ── */
.dados-group { margin-bottom: 10px; }
.dados-parent { font-weight: 600; font-size: 13px; }
.dados-children { margin-left: 24px; margin-top: 6px; display: flex; flex-direction: column; gap: 4px; }
.dados-children.collapsed { display: none; }
.form-check.sub { font-size: 12px; color: #b0b0c8; transition: opacity 0.2s; }
.form-check.sub:hover { color: var(--text); }
.form-check.sub.dimmed { opacity: 0.35; pointer-events: none; }
.field-src { font-size: 10px; color: var(--muted); margin-left: 6px; font-style: italic; }

/* ── Painel de empresas ── */
.empresas-panel { margin-top: 12px; }
.empresas-header { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.empresas-title  { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.5px; flex: 1; }
.empresas-list   { display: flex; flex-direction: column; gap: 3px; max-height: 180px; overflow-y: auto; }
.emp-row { display: flex; align-items: center; gap: 8px; font-size: 11px; padding: 4px 8px; border-radius: 6px; background: var(--bg); }
.emp-row .emp-icon  { flex-shrink: 0; }
.emp-row .emp-nome  { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.emp-row .emp-handle { color: var(--muted); font-size: 10px; }
.emp-row .emp-ts     { color: var(--muted); font-size: 10px; flex-shrink: 0; }
.emp-row.err .emp-nome { color: #ff8080; }
.emp-row .emp-err-detail { font-size: 10px; color: #ff6060; margin-top: 1px; }
.emp-row-full { flex-direction: column; align-items: flex-start; }
.retry-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.badge-erros { background: #ff4d4d22; color: var(--red); border: 1px solid #ff4d4d44; padding: 3px 8px; border-radius: 100px; font-size: 10px; font-weight: 700; }

/* ── Segment pills (filtro de tipo) ── */
.seg-pills { display: flex; gap: 8px; flex-wrap: wrap; }
.seg-pill  {
  display: flex; align-items: center; gap: 7px;
  padding: 7px 14px; border-radius: 100px;
  background: var(--bg); border: 1px solid var(--border);
  cursor: pointer; font-size: 12px; font-weight: 600;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
  user-select: none;
}
.seg-pill:has(input:checked) { border-color: var(--yellow); background: #f5ff3c12; color: var(--yellow); }
.seg-pill input { display: none; }

/* ── Preview de escopo ── */
.preview-box {
  background: var(--bg); border: 1px solid var(--border); border-radius: 8px;
  padding: 10px 14px; font-size: 13px; font-weight: 700;
  color: var(--muted); text-align: center; margin-top: 2px;
  min-height: 38px; display: flex; align-items: center; justify-content: center;
  transition: color 0.25s, border-color 0.25s;
}
.preview-box.ready  { color: var(--yellow); border-color: #f5ff3c44; }
.preview-box.empty  { color: var(--orange); border-color: #e8651a44; }
.preview-box.loading{ color: var(--muted); }

/* ── Visibility ── */
.hidden { display: none !important; }

/* ── Scrollbar ── */
::-webkit-scrollbar { width: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }

/* ── Spinner / blink ── */
@keyframes spin   { to { transform: rotate(360deg); } }
@keyframes blink  { 0%,100%{opacity:1} 50%{opacity:0.3} }
.spinner { display: inline-block; width: 10px; height: 10px; border: 2px solid transparent; border-top-color: currentColor; border-radius: 50%; animation: spin 0.7s linear infinite; vertical-align: middle; margin-right: 4px; }
.blink   { animation: blink 1.2s ease-in-out infinite; }
</style>
</head>
<body>
<div class="app">

  <!-- ── Topbar ── -->
  <header class="topbar">
    <div class="logo">gabster<span> atlas</span></div>
    <div class="dot" id="srv-dot"></div>
    <div class="server-label" id="srv-label">conectando…</div>
    <div class="spacer"></div>
    <div class="ts" id="clock"></div>
  </header>

  <!-- ── Main ── -->
  <div class="main">

    <!-- ── Left panel ── -->
    <div class="left">

      <!-- Stats -->
      <div class="card">
        <div class="card-title">Cobertura</div>
        <div class="stats-grid">
          <div class="stat-box"><div class="val" id="s-total">—</div><div class="lbl">Empresas</div></div>
          <div class="stat-box"><div class="val" id="s-ig">—</div><div class="lbl">Instagram</div></div>
          <div class="stat-box"><div class="val" id="s-arq">—</div><div class="lbl">Arquitetos</div></div>
        </div>
      </div>

      <!-- Instagram login -->
      <div class="card">
        <div class="card-title">Instagram — Autenticação</div>
        <div class="ig-status-row">
          <span class="ig-pill off" id="ig-pill">Desconectado</span>
          <span class="ig-detail" id="ig-detail">sessionid ausente</span>
        </div>
        <button class="btn btn-ig" id="btn-ig-login" style="width:100%" onclick="igLogin()">
          🔐 Fazer login no Instagram
        </button>
        <div id="ig-login-msg"></div>
      </div>

      <!-- Instagram agent -->
      <div class="card">
        <div class="card-title">Agente Instagram</div>
        <div class="agent-header">
          <div class="agent-icon ig">📸</div>
          <div>
            <div class="agent-name">Instagram Enrichment</div>
            <div class="agent-status" id="ig-agent-status">Aguardando</div>
          </div>
        </div>
        <div class="progress-wrap"><div class="progress-bar" id="ig-bar" style="width:0%"></div></div>
        <div class="progress-meta">
          <span id="ig-progress-txt">0 / 0</span>
          <span><span class="ok" id="ig-ok">✓ 0</span> &nbsp; <span class="erros" id="ig-err">✗ 0</span></span>
        </div>
        <div class="agent-row">
          <button class="btn btn-primary" id="btn-ig-start" onclick="igOpenModal()">▶ Iniciar lote</button>
          <button class="btn btn-danger hidden" id="btn-ig-stop"  onclick="igStop()">⏹ Parar</button>
          <button class="btn btn-outline" onclick="igSingle()">↻ Empresa única</button>
        </div>
        <!-- Histórico IG -->
        <div id="ig-history"></div>
        <!-- Empresas IG -->
        <div id="ig-empresas" class="empresas-panel" style="display:none"></div>
      </div>

      <!-- CAU agent -->
      <div class="card">
        <div class="card-title">Agente CAU-BR</div>
        <div class="agent-header">
          <div class="agent-icon" style="background:#1e3a5f;font-size:18px">🏛️</div>
          <div>
            <div class="agent-name">CAU-BR Enrichment</div>
            <div class="agent-status" id="cau-agent-status">Aguardando</div>
          </div>
        </div>
        <div class="progress-wrap"><div class="progress-bar" id="cau-bar" style="width:0%"></div></div>
        <div class="progress-meta">
          <span id="cau-progress-txt">0 / 0</span>
          <span><span class="ok" id="cau-ok">✓ 0</span> &nbsp; <span class="erros" id="cau-err">✗ 0</span></span>
        </div>
        <div class="agent-row">
          <button class="btn btn-primary" id="btn-cau-start" onclick="cauOpenModal()">▶ Iniciar lote</button>
          <button class="btn btn-danger hidden" id="btn-cau-stop" onclick="cauStop()">⏹ Parar</button>
        </div>
        <div id="cau-stats" style="font-size:11px;color:var(--muted);margin-top:6px"></div>
      </div>

      <!-- Google agent -->
      <div class="card">
        <div class="card-title">Agente Google</div>
        <div class="agent-header">
          <div class="agent-icon gg">🔍</div>
          <div>
            <div class="agent-name">Google Enrichment</div>
            <div class="agent-status" id="gg-agent-status">Aguardando</div>
          </div>
        </div>
        <div class="progress-wrap"><div class="progress-bar" id="gg-bar" style="width:0%"></div></div>
        <div class="progress-meta">
          <span id="gg-progress-txt">0 / 0</span>
          <span><span class="ok" id="gg-ok">✓ 0</span> &nbsp; <span class="erros" id="gg-err">✗ 0</span></span>
        </div>
        <div class="agent-row">
          <button class="btn btn-primary" id="btn-gg-start" onclick="ggOpenModal()">▶ Iniciar lote</button>
          <button class="btn btn-danger hidden" id="btn-gg-stop"  onclick="ggStop()">⏹ Parar</button>
          <button class="btn btn-outline" onclick="ggSingle()">↻ Empresa única</button>
        </div>
        <!-- Histórico GG -->
        <div id="gg-history"></div>
        <!-- Empresas GG -->
        <div id="gg-empresas" class="empresas-panel" style="display:none"></div>
      </div>

    </div><!-- /left -->

    <!-- ── Right panel: Logs ── -->
    <div class="right">
      <div class="logs-header">
        <span class="logs-title">Logs em tempo real</span>
        <div class="logs-actions">
          <span class="badge badge-ssec" id="sse-badge">SSE —</span>
          <button class="btn btn-outline" style="padding:4px 10px;font-size:11px" onclick="clearLogs()">Limpar</button>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:var(--muted);cursor:pointer">
            <input type="checkbox" id="auto-scroll" checked style="accent-color:var(--yellow)"> Auto-scroll
          </label>
        </div>
      </div>
      <div class="logs-wrap" id="logs-wrap"></div>
    </div>

  </div><!-- /main -->
</div><!-- /app -->

<!-- ═══════════════════ MODAL INSTAGRAM ═══════════════════ -->
<div class="modal-overlay hidden" id="modal-ig">
  <div class="modal">
    <div class="modal-title">▶ Iniciar lote — <span>Instagram</span></div>

    <div class="form-row">
      <label class="form-label">Tamanho do lote (empresas em paralelo)</label>
      <div class="form-row-range">
        <input type="range" class="form-range" id="ig-lote" min="1" max="3" value="2"
               oninput="document.getElementById('ig-lote-val').textContent=this.value">
        <span class="range-val" id="ig-lote-val">2</span>
      </div>
    </div>

    <div class="form-row">
      <label class="form-label">Filtrar por UF (opcional)</label>
      <input type="text" class="form-input" id="ig-uf" placeholder="Ex: SP, SC, RS…" maxlength="2"
             style="text-transform:uppercase"
             oninput="this.value=this.value.toUpperCase(); igFetchPreview()">
    </div>

    <!-- Tipo de empresa -->
    <div class="modal-section">
      <div class="modal-section-title">Tipo de empresa</div>
      <div class="seg-pills">
        <label class="seg-pill">
          <input type="checkbox" id="ig-seg-marcenaria" checked onchange="igFetchPreview()">
          🪵 Marcenaria
        </label>
        <label class="seg-pill">
          <input type="checkbox" id="ig-seg-arquiteto" checked onchange="igFetchPreview()">
          🏛️ Arquitetura
        </label>
        <label class="seg-pill">
          <input type="checkbox" id="ig-seg-industria" checked onchange="igFetchPreview()">
          🏭 Indústria
        </label>
      </div>
    </div>

    <!-- Preview de escopo -->
    <div class="preview-box loading" id="ig-preview">Calculando escopo…</div>

    <!-- Dados a coletar -->
    <div class="modal-section">
      <div class="modal-section-title">Dados a coletar</div>

      <div class="dados-group">
        <label class="form-check dados-parent" onclick="toggleGroup('ig-g-perfil', this)">
          <input type="checkbox" id="ig-perfil-toggle" checked>
          <span>📊 Perfil do Instagram</span>
        </label>
        <div class="dados-children" id="ig-g-perfil">
          <label class="form-check sub"><input type="checkbox" id="ig-d-seguidores" checked> Seguidores</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-seguindo" checked> Seguindo</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-posts-total" checked> Total de posts</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-bio" checked> Bio / descrição</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-verificado" checked> Conta verificada</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-ultima-post" checked> Última postagem</label>
        </div>
      </div>

      <div class="dados-group">
        <label class="form-check dados-parent" onclick="toggleGroup('ig-g-postagens', this)">
          <input type="checkbox" id="ig-postagens-toggle" checked>
          <span>🖼️ Postagens recentes</span>
        </label>
        <div class="dados-children" id="ig-g-postagens">
          <div class="form-row" style="margin-bottom:8px">
            <label class="form-label" style="margin-bottom:4px">Coletar últimas N postagens</label>
            <div class="form-row-range">
              <input type="range" class="form-range" id="ig-posts" min="5" max="50" step="5" value="10"
                     oninput="document.getElementById('ig-posts-val').textContent=this.value">
              <span class="range-val" id="ig-posts-val">10</span>
            </div>
          </div>
          <label class="form-check sub"><input type="checkbox" id="ig-d-curtidas" checked> Curtidas por post</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-comentarios" checked> Comentários por post</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-legenda" checked> Legenda do post</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-data-post" checked> Data de publicação</label>
        </div>
      </div>

      <div class="dados-group">
        <label class="form-check dados-parent" onclick="toggleGroup('ig-g-arq', this)">
          <input type="checkbox" id="ig-arq-toggle" checked>
          <span>🏛️ Detecção de arquitetos</span>
        </label>
        <div class="dados-children" id="ig-g-arq">
          <div class="form-row" style="margin-bottom:8px">
            <label class="form-label" style="margin-bottom:4px">Analisar arquitetos em N postagens</label>
            <div class="form-row-range">
              <input type="range" class="form-range" id="ig-arq" min="10" max="50" step="10" value="50"
                     oninput="document.getElementById('ig-arq-val').textContent=this.value">
              <span class="range-val" id="ig-arq-val">50</span>
            </div>
          </div>
          <label class="form-check sub"><input type="checkbox" id="ig-d-arq-handle" checked> @handle do arquiteto</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-arq-tipo" checked> Tipo de relação (parceria/menção)</label>
          <label class="form-check sub"><input type="checkbox" id="ig-d-arq-snippet" checked> Trecho da legenda (evidência)</label>
        </div>
      </div>
    </div>

    <!-- Opções de filtragem -->
    <div class="modal-section">
      <div class="modal-section-title">Opções de filtragem</div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="ig-nao-analisados" checked onchange="igFetchPreview()">
          Apenas empresas não analisadas
        </label>
      </div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="ig-handle-sem-dados" onchange="igFetchPreview()">
          Apenas com @ já mapeado mas sem dados coletados
        </label>
      </div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="ig-ignorar-google">
          🚫 Ignorar busca no Google (use quando bloqueado por CAPTCHA)
        </label>
      </div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="ig-icp">
          Priorizar perfil ICP (ME/EPP, estados-chave)
        </label>
      </div>
    </div>

    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal('modal-ig')">Cancelar</button>
      <button class="btn btn-primary" onclick="igLoteStart()">▶ Iniciar</button>
    </div>
  </div>
</div>

<!-- ═══════════════════ MODAL GOOGLE ═══════════════════ -->
<div class="modal-overlay hidden" id="modal-gg">
  <div class="modal">
    <div class="modal-title">▶ Iniciar lote — <span>Google</span></div>

    <div class="form-row">
      <label class="form-label">Tamanho do lote (empresas em paralelo)</label>
      <div class="form-row-range">
        <input type="range" class="form-range" id="gg-lote" min="1" max="5" value="3"
               oninput="document.getElementById('gg-lote-val').textContent=this.value">
        <span class="range-val" id="gg-lote-val">3</span>
      </div>
    </div>

    <div class="form-row">
      <label class="form-label">Filtrar por UF (opcional)</label>
      <input type="text" class="form-input" id="gg-uf" placeholder="Ex: SP, SC, RS…" maxlength="2"
             style="text-transform:uppercase" oninput="this.value=this.value.toUpperCase()">
    </div>

    <!-- Dados a coletar -->
    <div class="modal-section">
      <div class="modal-section-title">Dados a coletar</div>

      <div class="dados-group">
        <label class="form-check dados-parent">
          <input type="checkbox" id="gg-d-instagram" checked>
          <span>📸 Handle e seguidores do Instagram</span>
          <span class="field-src">via DuckDuckGo</span>
        </label>
        <div style="font-size:11px;color:var(--muted);padding:2px 0 8px 25px">Busca o @handle e número de seguidores da marcenaria no Instagram</div>
      </div>

      <div class="dados-group">
        <label class="form-check dados-parent" onclick="toggleGroup('gg-g-maps', this)">
          <input type="checkbox" id="gg-maps-toggle" checked>
          <span>🗺️ Google Maps</span>
        </label>
        <div class="dados-children" id="gg-g-maps">
          <label class="form-check sub">
            <input type="checkbox" id="gg-d-nota" checked> ⭐ Nota e avaliações
            <span class="field-src">ex: 4.7★ · 312 avaliações</span>
          </label>
          <label class="form-check sub">
            <input type="checkbox" id="gg-d-site" checked> 🌐 Site do negócio
            <span class="field-src">URL detectada no Maps</span>
          </label>
          <label class="form-check sub">
            <input type="checkbox" id="gg-d-telefone" checked> 📞 Telefone
            <span class="field-src">salvo em empresas.telefone</span>
          </label>
          <label class="form-check sub">
            <input type="checkbox" id="gg-d-endereco" checked> 📍 Endereço completo
            <span class="field-src">rua, número, bairro</span>
          </label>
        </div>
      </div>
    </div>

    <!-- Opções de filtragem -->
    <div class="modal-section">
      <div class="modal-section-title">Opções de filtragem</div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="gg-apenas-vazios" checked>
          Apenas empresas sem dados Google/Instagram
        </label>
      </div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="gg-icp">
          Priorizar perfil ICP (ME/EPP, estados-chave)
        </label>
      </div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="gg-priorizar-instagram" checked>
          Priorizar empresas com Instagram já mapeado
        </label>
      </div>
    </div>

    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal('modal-gg')">Cancelar</button>
      <button class="btn btn-primary" onclick="ggLoteStart()">▶ Iniciar</button>
    </div>
  </div>
</div>

<!-- ── Modal CAU-BR ─────────────────────────────────────────── -->
<div class="modal-overlay hidden" id="modal-cau">
  <div class="modal-card">
    <div class="modal-title">▶ Iniciar lote — <span>CAU-BR</span></div>

    <div class="modal-section">
      <div class="modal-section-title">Configuração</div>
      <div class="form-row">
        <label class="form-label">Tamanho do lote</label>
        <input type="range" id="cau-lote" min="1" max="3" value="1" oninput="this.nextElementSibling.textContent=this.value">
        <span>1</span>
      </div>
      <div class="form-row">
        <label class="form-label">Filtrar por UF (opcional)</label>
        <input type="text" id="cau-uf" maxlength="2" placeholder="Ex: SP, SC, RS..."
          style="width:80px;padding:6px 8px;background:var(--bg);border:1px solid var(--border);border-radius:6px;color:var(--fg);font-size:13px">
      </div>
    </div>

    <div class="modal-section">
      <div class="modal-section-title">Opções</div>
      <div class="form-row">
        <label class="form-check">
          <input type="checkbox" id="cau-apenas-nao-verificados" checked>
          Apenas arquitetos ainda não verificados no CAU
        </label>
      </div>
    </div>

    <div class="modal-footer">
      <button class="btn btn-outline" onclick="closeModal('modal-cau')">Cancelar</button>
      <button class="btn btn-primary" onclick="cauLoteStart()">▶ Iniciar</button>
    </div>
  </div>
</div>

<script>
const API = '';

// ─── Helpers CSS ─────────────────────────────────────────────
HTMLElement.prototype.show = function() { this.classList.remove('hidden'); return this; };
HTMLElement.prototype.hide = function() { this.classList.add('hidden');    return this; };

// ─── Clock ───────────────────────────────────────────────────
function tick() { document.getElementById('clock').textContent = new Date().toLocaleTimeString('pt-BR'); }
tick(); setInterval(tick, 1000);

// ─── Modals ──────────────────────────────────────────────────
function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}
function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}
// Clique fora fecha o modal
document.querySelectorAll('.modal-overlay').forEach(el => {
  el.addEventListener('click', e => { if (e.target === el) el.classList.add('hidden'); });
});

function igOpenModal() { restoreIgModal(); openModal('modal-ig'); igFetchPreview(); }
function ggOpenModal() { restoreGgModal(); openModal('modal-gg'); }

// ─── localStorage helpers ─────────────────────────────────────
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
function lsGet(k, def) { try { const v = localStorage.getItem(k); return v !== null ? JSON.parse(v) : def; } catch { return def; } }
function setRange(id, val) { const el = document.getElementById(id); if (el) { el.value = val; el.dispatchEvent(new Event('input')); } }
function setCb(id, val)    { const el = document.getElementById(id); if (el) el.checked = !!val; }
function setInp(id, val)   { const el = document.getElementById(id); if (el) el.value = val ?? ''; }

function saveIgModal() {
  lsSet('atlas_ig', {
    lote:          document.getElementById('ig-lote').value,
    posts:         document.getElementById('ig-posts').value,
    arq:           document.getElementById('ig-arq').value,
    uf:            document.getElementById('ig-uf').value,
    naoAnalisados:  cb('ig-nao-analisados'),
    handleSemDados: cb('ig-handle-sem-dados'),
    ignorarGoogle:  cb('ig-ignorar-google'),
    icp:           cb('ig-icp'),
    perfil:        cb('ig-perfil-toggle'),
    postagens:     cb('ig-postagens-toggle'),
    arqToggle:     cb('ig-arq-toggle'),
    segMarcenaria: cb('ig-seg-marcenaria'),
    segArquiteto:  cb('ig-seg-arquiteto'),
    segIndustria:  cb('ig-seg-industria'),
  });
}

function restoreIgModal() {
  const s = lsGet('atlas_ig', {});
  if (s.lote  !== undefined) setRange('ig-lote',  s.lote);
  if (s.posts !== undefined) setRange('ig-posts', s.posts);
  if (s.arq   !== undefined) setRange('ig-arq',   s.arq);
  if (s.uf    !== undefined) setInp('ig-uf', s.uf);
  if (s.naoAnalisados  !== undefined) setCb('ig-nao-analisados',   s.naoAnalisados);
  if (s.handleSemDados !== undefined) setCb('ig-handle-sem-dados', s.handleSemDados);
  if (s.ignorarGoogle  !== undefined) setCb('ig-ignorar-google',   s.ignorarGoogle);
  if (s.icp   !== undefined) setCb('ig-icp', s.icp);
  if (s.perfil    !== undefined) { setCb('ig-perfil-toggle',    s.perfil);    applyGroupDim('ig-g-perfil',    s.perfil); }
  if (s.postagens !== undefined) { setCb('ig-postagens-toggle', s.postagens); applyGroupDim('ig-g-postagens', s.postagens); }
  if (s.arqToggle !== undefined) { setCb('ig-arq-toggle',       s.arqToggle); applyGroupDim('ig-g-arq',       s.arqToggle); }
  if (s.segMarcenaria !== undefined) setCb('ig-seg-marcenaria', s.segMarcenaria);
  if (s.segArquiteto  !== undefined) setCb('ig-seg-arquiteto',  s.segArquiteto);
  if (s.segIndustria  !== undefined) setCb('ig-seg-industria',  s.segIndustria);
}

function saveGgModal() {
  lsSet('atlas_gg', {
    lote:        document.getElementById('gg-lote').value,
    uf:          document.getElementById('gg-uf').value,
    apenasVazios:       cb('gg-apenas-vazios'),
    icp:               cb('gg-icp'),
    priorizarInstagram: cb('gg-priorizar-instagram'),
    instagram:   cb('gg-d-instagram'),
    maps:        cb('gg-maps-toggle'),
    nota:        cb('gg-d-nota'),
    site:        cb('gg-d-site'),
    telefone:    cb('gg-d-telefone'),
    endereco:    cb('gg-d-endereco'),
  });
}

function restoreGgModal() {
  const s = lsGet('atlas_gg', {});
  if (s.lote !== undefined)        setRange('gg-lote', s.lote);
  if (s.uf   !== undefined)        setInp('gg-uf', s.uf);
  if (s.apenasVazios       !== undefined) setCb('gg-apenas-vazios',        s.apenasVazios);
  if (s.icp               !== undefined) setCb('gg-icp',                  s.icp);
  if (s.priorizarInstagram !== undefined) setCb('gg-priorizar-instagram',  s.priorizarInstagram);
  if (s.instagram !== undefined)   setCb('gg-d-instagram', s.instagram);
  if (s.maps !== undefined)        { setCb('gg-maps-toggle', s.maps); applyGroupDim('gg-g-maps', s.maps); }
  if (s.nota     !== undefined)    setCb('gg-d-nota',     s.nota);
  if (s.site     !== undefined)    setCb('gg-d-site',     s.site);
  if (s.telefone !== undefined)    setCb('gg-d-telefone', s.telefone);
  if (s.endereco !== undefined)    setCb('gg-d-endereco', s.endereco);
}

// ─── Preview de escopo Instagram ─────────────────────────────
let _previewTimer = null;

function igFetchPreview() {
  clearTimeout(_previewTimer);
  const box = document.getElementById('ig-preview');
  if (!box) return;
  box.className = 'preview-box loading';
  box.textContent = '⏳ Calculando…';

  _previewTimer = setTimeout(async () => {
    const uf   = document.getElementById('ig-uf')?.value.trim() || '';
    const naoA        = cb('ig-nao-analisados');
    const handleSemD  = cb('ig-handle-sem-dados');
    const segs = [];
    if (cb('ig-seg-marcenaria')) segs.push('marcenaria');
    if (cb('ig-seg-arquiteto'))  segs.push('arquiteto');
    if (cb('ig-seg-industria'))  segs.push('industria');

    const params = new URLSearchParams();
    if (uf)          params.set('uf', uf);
    params.set('apenasNaoAnalisados', naoA ? 'true' : 'false');
    if (handleSemD) params.set('apenasHandleSemDados', 'true');
    if (segs.length) params.set('segmentos', segs.join(','));

    try {
      const r = await fetch(API + '/api/v1/instagram/preview?' + params.toString());
      const d = await r.json();
      if (d.success) {
        const n = d.data.total;
        if (n === 0) {
          box.className = 'preview-box empty';
          box.textContent = '⚠️ Nenhuma empresa encontrada com esses filtros';
        } else {
          box.className = 'preview-box ready';
          box.textContent = '📊 ' + n.toLocaleString('pt-BR') + ' empresa' + (n !== 1 ? 's' : '') + ' serão buscadas';
        }
      } else {
        box.className = 'preview-box'; box.textContent = '—';
      }
    } catch {
      box.className = 'preview-box'; box.textContent = '—';
    }
  }, 420);
}

/** Aplica / remove o estado "dimmed" nos filhos .sub de um grupo */
function applyGroupDim(childrenId, checked) {
  const children = document.getElementById(childrenId);
  if (!children) return;
  children.querySelectorAll('.sub').forEach(el => {
    if (!checked) el.classList.add('dimmed');
    else el.classList.remove('dimmed');
  });
}

/** Expande/colapsa os sub-checkboxes e mantém o pai sincronizado */
function toggleGroup(childrenId, labelEl) {
  // O clique chega no <label>; o checkbox filho será o primeiro <input>
  const parentCb = labelEl.querySelector('input[type="checkbox"]');
  // Aguarda um tick para o checkbox já ter mudado de estado
  setTimeout(() => applyGroupDim(childrenId, parentCb ? parentCb.checked : true), 0);
}

/** Lê valor de um checkbox com segurança */
function cb(id) { const el = document.getElementById(id); return el ? el.checked : true; }

// ─── Logs ─────────────────────────────────────────────────────
const logsWrap = document.getElementById('logs-wrap');
let logCount = 0;
const MAX_DOM_LOGS = 800;

function fmtTs(iso) {
  try { return new Date(iso).toLocaleTimeString('pt-BR'); } catch { return ''; }
}

function appendLog(entry) {
  if (logCount >= MAX_DOM_LOGS) logsWrap.firstChild?.remove();
  const el = document.createElement('div');
  el.className = 'log-entry ' + (entry.level || 'log');
  el.innerHTML =
    '<span class="log-ts">' + fmtTs(entry.ts) + '</span>' +
    '<span class="log-text">' + escHtml(entry.text) + '</span>';
  logsWrap.appendChild(el);
  logCount++;
  if (document.getElementById('auto-scroll').checked) logsWrap.scrollTop = logsWrap.scrollHeight;
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function clearLogs() { logsWrap.innerHTML = ''; logCount = 0; }

// ─── SSE ──────────────────────────────────────────────────────
let sseRetryTimer = null;

function connectSSE() {
  const es = new EventSource(API + '/dashboard/events');
  const badge = document.getElementById('sse-badge');

  es.onopen = () => {
    badge.textContent = 'SSE ●'; badge.style.color = '#3ddc84';
    document.getElementById('srv-dot').className = 'dot ok';
    document.getElementById('srv-label').textContent = 'servidor online';
  };
  es.addEventListener('log', e => { try { appendLog(JSON.parse(e.data)); } catch {} });
  es.addEventListener('ping', () => {});
  es.addEventListener('agent-complete', e => {
    try {
      const d = JSON.parse(e.data);
      notificarConclusao(d);
    } catch {}
  });
  es.onerror = () => {
    es.close();
    badge.textContent = 'SSE ○'; badge.style.color = '';
    document.getElementById('srv-dot').className = 'dot';
    document.getElementById('srv-label').textContent = 'reconectando…';
    clearTimeout(sseRetryTimer);
    sseRetryTimer = setTimeout(connectSSE, 3000);
  };
}
connectSSE();

// ─── State polling ────────────────────────────────────────────
async function pollState() {
  try {
    const r = await fetch(API + '/dashboard/state');
    if (!r.ok) return;
    const { instagram, google, stats } = await r.json();

    // Stats
    if (stats) {
      document.getElementById('s-total').textContent = fmt(stats.total_empresas);
      document.getElementById('s-ig').textContent    = fmt(stats.com_handle);
      document.getElementById('s-arq').textContent   = fmt(stats.com_arquitetos);
    }

    // Instagram auth
    const pill = document.getElementById('ig-pill'), detail = document.getElementById('ig-detail');
    if (instagram?.login?.temSessionId) {
      pill.className = 'ig-pill ok'; pill.textContent = 'Conectado';
      detail.textContent = instagram.login.sessionFileExiste ? 'sessão salva ✓' : 'sessionid ativo';
    } else {
      pill.className = 'ig-pill off'; pill.textContent = 'Desconectado';
      detail.textContent = instagram?.login?.sessionFileExiste ? 'arquivo salvo, aguardando contexto' : 'sessionid ausente';
    }

    renderAgent('ig', instagram?.progresso);
    renderAgent('gg', google?.progresso);
    renderHistory('ig', instagram?.progresso?.historico, instagram?.progresso?.empresasComErro?.length);
    renderHistory('gg', google?.progresso?.historico, google?.progresso?.empresasComErro?.length);
    renderEmpresas('ig', instagram?.progresso?.ultimasEmpresas, instagram?.progresso?.empresasComErro);
    renderEmpresas('gg', google?.progresso?.ultimasEmpresas, google?.progresso?.empresasComErro);
  } catch {}
}

function renderAgentCau(prog) {
  if (!prog) return;
  const pct = prog.total > 0 ? Math.round((prog.processados / prog.total) * 100) : 0;
  document.getElementById('cau-bar').style.width = pct + '%';
  document.getElementById('cau-progress-txt').textContent = fmt(prog.processados) + ' / ' + fmt(prog.total);
  document.getElementById('cau-ok').textContent  = '✓ ' + fmt(prog.ok);
  document.getElementById('cau-err').textContent = '✗ ' + fmt(prog.erros);
  const statusEl = document.getElementById('cau-agent-status');
  const startBtn = document.getElementById('btn-cau-start');
  const stopBtn  = document.getElementById('btn-cau-stop');
  if (prog.rodando) {
    statusEl.className = 'agent-status running';
    statusEl.innerHTML = '<span class="spinner blink"></span> Rodando — ' + pct + '%';
    startBtn.hide(); stopBtn.show();
  } else if (prog.processados > 0) {
    statusEl.className = 'agent-status';
    statusEl.textContent = '✓ ' + fmt(prog.ok) + ' verificados · ' + fmt(prog.semRegistro || 0) + ' sem registro';
    startBtn.show(); stopBtn.hide();
  } else {
    statusEl.className = 'agent-status';
    statusEl.textContent = 'Aguardando';
    startBtn.show(); stopBtn.hide();
  }
}

function renderAgent(prefix, prog) {
  if (!prog) return;
  const pct = prog.total > 0 ? Math.round((prog.processados / prog.total) * 100) : 0;
  document.getElementById(prefix + '-bar').style.width = pct + '%';
  document.getElementById(prefix + '-progress-txt').textContent = fmt(prog.processados) + ' / ' + fmt(prog.total);
  document.getElementById(prefix + '-ok').textContent  = '✓ ' + fmt(prog.ok);
  document.getElementById(prefix + '-err').textContent = '✗ ' + fmt(prog.erros);

  const statusEl = document.getElementById(prefix + '-agent-status');
  const startBtn = document.getElementById('btn-' + prefix + '-start');
  const stopBtn  = document.getElementById('btn-' + prefix + '-stop');

  if (prog.rodando) {
    statusEl.className  = 'agent-status running';
    statusEl.innerHTML  = '<span class="spinner blink"></span> Rodando — ' + pct + '%';
    startBtn.hide(); stopBtn.show();
  } else if (prog.erros > 0 && prog.processados > 0) {
    statusEl.className  = 'agent-status stopped';
    statusEl.textContent = 'Concluído com erros';
    startBtn.show(); stopBtn.hide();
  } else if (prog.processados > 0) {
    statusEl.className  = 'agent-status';
    statusEl.textContent = 'Concluído ✓ ' + fmtTime(prog.iniciadoEm);
    startBtn.show(); stopBtn.hide();
  } else {
    statusEl.className  = 'agent-status';
    statusEl.textContent = 'Aguardando';
    startBtn.show(); stopBtn.hide();
  }
}

function renderHistory(prefix, hist, numErros) {
  const el = document.getElementById(prefix + '-history');
  if (!hist || !hist.length) { el.innerHTML = ''; return; }
  const items = hist.slice(0, 5).map(r => {
    const dur = r.finalizadoEm && r.iniciadoEm
      ? Math.round((new Date(r.finalizadoEm) - new Date(r.iniciadoEm)) / 1000)
      : 0;
    const durStr = dur >= 3600 ? (dur / 3600).toFixed(1) + 'h' : dur >= 60 ? Math.round(dur / 60) + 'min' : dur + 's';
    return \`<div class="history-item">
      <span class="h-date">\${fmtTime(r.iniciadoEm)}</span>
      <span>\${fmt(r.total)} emp · \${durStr}</span>
      \${r.parado ? '<span class="h-stop">🛑</span>' : ''}
      <span class="h-stat">
        <span class="h-ok">✓\${fmt(r.ok)}</span>
        <span class="h-err">✗\${fmt(r.erros)}</span>
      </span>
    </div>\`;
  }).join('');

  const retryBtn = numErros > 0
    ? \`<div class="retry-row">
        <span class="badge-erros">⚠ \${numErros} com erro</span>
        <button class="btn btn-outline" style="padding:4px 10px;font-size:11px" onclick="\${prefix}Retry()">↻ Tentar novamente</button>
      </div>\`
    : '';

  el.innerHTML = '<div class="history-label">Histórico</div><div class="history-list">' + items + '</div>' + retryBtn;
}

function renderEmpresas(prefix, empresas, erros) {
  const el = document.getElementById(prefix + '-empresas');
  if (!empresas || !empresas.length) { el.style.display = 'none'; return; }
  el.style.display = 'block';

  const isIg = prefix === 'ig';
  const rows = empresas.slice(0, 20).map(e => {
    const icon = e.ok ? '✅' : '❌';
    const handleStr = isIg && e.handle ? \`<span class="emp-handle">@\${e.handle}</span>\` : '';
    const errStr = !e.ok && e.erro ? \`<span class="emp-err-detail">\${escHtml(e.erro.slice(0, 60))}</span>\` : '';
    return \`<div class="emp-row \${e.ok ? '' : 'err'}">
      <span class="emp-icon">\${icon}</span>
      <span class="emp-nome" title="\${escHtml(e.nome)}">\${escHtml(e.nome)}</span>
      \${handleStr}
      <span class="emp-ts">\${fmtTime(e.ts)}</span>
      \${errStr}
    </div>\`;
  }).join('');

  el.innerHTML = \`<div class="empresas-header">
    <span class="empresas-title">Últimas empresas processadas</span>
  </div>
  <div class="empresas-list">\${rows}</div>\`;
}

// ─── Notificações ─────────────────────────────────────────────
let _notifPermissao = false;
(async () => {
  if ('Notification' in window) {
    if (Notification.permission === 'granted') { _notifPermissao = true; }
    else if (Notification.permission !== 'denied') {
      const perm = await Notification.requestPermission();
      _notifPermissao = perm === 'granted';
    }
  }
})();

function notificarConclusao(d) {
  const agente = d.agente === 'instagram' ? 'Instagram' : 'Google';
  const emoji  = d.parado ? '🛑' : (d.erros > 0 ? '⚠️' : '✅');
  const titulo = \`\${emoji} \${agente} — lote concluído\`;
  const corpo  = \`✓ \${d.ok} · ✗ \${d.erros}\${d.parado ? ' · parado' : ''}\`;
  if (_notifPermissao) {
    try { new Notification(titulo, { body: corpo, icon: '/favicon.ico' }); } catch {}
  }
  // Também mostra um banner no topo do painel
  showBanner(titulo + '  ' + corpo, d.erros > 0 ? 'warn' : 'ok');
}

let _bannerTimer = null;
function showBanner(msg, type) {
  let b = document.getElementById('notify-banner');
  if (!b) {
    b = document.createElement('div');
    b.id = 'notify-banner';
    b.style.cssText = 'position:fixed;top:56px;left:0;right:0;z-index:200;padding:10px 20px;font-size:13px;font-weight:700;text-align:center;transition:opacity 0.4s';
    document.body.appendChild(b);
  }
  b.textContent = msg;
  b.style.background = type === 'ok' ? '#1a3a2a' : '#3a2a1a';
  b.style.color       = type === 'ok' ? '#3ddc84' : '#ffd060';
  b.style.opacity = '1';
  clearTimeout(_bannerTimer);
  _bannerTimer = setTimeout(() => { b.style.opacity = '0'; }, 6000);
}

function fmt(n)      { return n == null ? '—' : Number(n).toLocaleString('pt-BR'); }
function fmtTime(iso){ try { return new Date(iso).toLocaleTimeString('pt-BR'); } catch { return ''; } }

pollState();
setInterval(pollState, 4000);

// ─── Instagram actions ────────────────────────────────────────
async function igLogin() {
  const btn = document.getElementById('btn-ig-login');
  const msg = document.getElementById('ig-login-msg');
  btn.disabled = true; btn.textContent = '⏳ Abrindo browser…';
  msg.className = ''; msg.textContent = 'Aguardando resposta do servidor…';
  try {
    const r = await fetch(API + '/api/v1/instagram/login', { method: 'POST' });
    const d = await r.json();
    if (d.success) { msg.className = 'ok';    msg.textContent = '✓ ' + (d.message || 'Login realizado!'); }
    else           { msg.className = 'error'; msg.textContent = '✗ ' + (d.error?.message || d.message || 'Falha'); }
  } catch (e) { msg.className = 'error'; msg.textContent = '✗ Erro de rede: ' + e.message; }
  finally { btn.disabled = false; btn.textContent = '🔐 Fazer login no Instagram'; pollState(); }
}

async function igLoteStart() {
  saveIgModal();
  closeModal('modal-ig');
  const lote             = parseInt(document.getElementById('ig-lote').value);
  const coletarPosts     = parseInt(document.getElementById('ig-posts').value);
  const analisarArqPosts = parseInt(document.getElementById('ig-arq').value);
  const uf               = document.getElementById('ig-uf').value.trim() || undefined;
  const apenasNaoAnalisados  = cb('ig-nao-analisados');
  const apenasHandleSemDados = cb('ig-handle-sem-dados');
  const ignorarGoogle        = cb('ig-ignorar-google');
  const priorizarICP         = cb('ig-icp');

  // Filtro de segmento — envia apenas os tipos selecionados
  const segmentos = [];
  if (cb('ig-seg-marcenaria')) segmentos.push('marcenaria');
  if (cb('ig-seg-arquiteto'))  segmentos.push('arquiteto');
  if (cb('ig-seg-industria'))  segmentos.push('industria');

  // Flags de dados — grupo pai desativado = toda a seção ignorada
  const coletarPerfil      = cb('ig-perfil-toggle');
  const coletarPostagens   = cb('ig-postagens-toggle');
  const detectarArquitetos = cb('ig-arq-toggle');

  // Sempre reseta estado travado antes de tentar iniciar
  await igReset();

  try {
    const r = await fetch(API + '/api/v1/instagram/lote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lote, coletarPosts, analisarArqPosts,
        apenasNaoAnalisados, apenasHandleSemDados,
        ignorarGoogle,
        priorizarICP, uf,
        segmentos: segmentos.length > 0 ? segmentos : undefined,
        coletarPerfil, coletarPostagens, detectarArquitetos,
      }),
    });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
  } catch (e) { alert('Erro de rede: ' + e.message); }
  finally { pollState(); }
}

async function igReset() {
  try {
    await fetch(API + '/api/v1/instagram/reset', { method: 'POST' });
  } catch {}
}

async function igStop() {
  try {
    const r = await fetch(API + '/api/v1/instagram/parar', { method: 'POST' });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
  } catch (e) { alert('Erro de rede: ' + e.message); }
}

async function igSingle() {
  const id = prompt('UUID da empresa:');
  if (!id) return;
  const r = await fetch(API + '/api/v1/instagram/empresa/' + id.trim(), { method: 'POST' });
  const d = await r.json();
  alert(d.success ? '✓ Concluído' : '✗ ' + (d.error?.message || JSON.stringify(d)));
  pollState();
}

// ─── Google actions ───────────────────────────────────────────
async function ggLoteStart() {
  saveGgModal();
  closeModal('modal-gg');
  const lote         = parseInt(document.getElementById('gg-lote').value);
  const uf           = document.getElementById('gg-uf').value.trim() || undefined;
  const apenasVazios = cb('gg-apenas-vazios');
  const priorizarICP          = cb('gg-icp');
  const priorizarComInstagram = cb('gg-priorizar-instagram');

  // Flags de dados
  const coletarInstagram = cb('gg-d-instagram');
  const mapsAtivo        = cb('gg-maps-toggle');
  const coletarNota      = mapsAtivo && cb('gg-d-nota');
  const coletarSite      = mapsAtivo && cb('gg-d-site');
  const coletarTelefone  = mapsAtivo && cb('gg-d-telefone');
  const coletarEndereco  = mapsAtivo && cb('gg-d-endereco');

  try {
    const r = await fetch(API + '/api/v1/enriquecimento/lote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lote, apenasVazios, priorizarICP, priorizarComInstagram, uf,
        coletarInstagram, coletarNota, coletarSite, coletarTelefone, coletarEndereco,
      }),
    });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
  } catch (e) { alert('Erro de rede: ' + e.message); }
  finally { pollState(); }
}

async function ggStop() {
  try {
    const r = await fetch(API + '/api/v1/enriquecimento/parar', { method: 'POST' });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
  } catch (e) { alert('Erro de rede: ' + e.message); }
}

async function ggSingle() {
  const id = prompt('UUID da empresa:');
  if (!id) return;
  const r = await fetch(API + '/api/v1/enriquecimento/empresa/' + id.trim(), { method: 'POST' });
  const d = await r.json();
  alert(d.success ? '✓ Concluído' : '✗ ' + (d.error?.message || JSON.stringify(d)));
  pollState();
}

// ─── CAU actions ─────────────────────────────────────────────
function cauOpenModal() { openModal('modal-cau'); cauLoadStats(); }

async function cauLoteStart() {
  closeModal('modal-cau');
  const lote              = parseInt(document.getElementById('cau-lote').value);
  const uf                = document.getElementById('cau-uf').value.trim() || undefined;
  const apenasNaoVerificados = document.getElementById('cau-apenas-nao-verificados').checked;
  try {
    const r = await fetch(API + '/api/v1/cau/lote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lote, uf, apenasNaoVerificados }),
    });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
    else pollState();
  } catch (e) { alert('Erro de rede: ' + e.message); }
}

async function cauStop() {
  try {
    await fetch(API + '/api/v1/cau/parar', { method: 'POST' });
    pollState();
  } catch (e) { alert('Erro: ' + e.message); }
}

async function cauLoadStats() {
  try {
    const r = await fetch(API + '/api/v1/cau/stats');
    const d = await r.json();
    if (d.success) {
      const s = d.data;
      document.getElementById('cau-stats').innerHTML =
        'Total: <b>' + s.total_arquitetos + '</b> | ' +
        'Verificados: <b>' + s.verificados + '</b> | ' +
        'Com CAU: <b>' + s.com_registro + '</b> | ' +
        'Ativos: <span style="color:#4ade80"><b>' + s.ativos + '</b></span>';
    }
  } catch { /* silencioso */ }
}

// ─── Retry actions ────────────────────────────────────────────
async function igRetry() {
  try {
    const r = await fetch(API + '/api/v1/instagram/retry', { method: 'POST' });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
    else { showBanner('↻ Reprocessando ' + (d.message || '') , 'warn'); pollState(); }
  } catch (e) { alert('Erro de rede: ' + e.message); }
}

async function ggRetry() {
  try {
    const r = await fetch(API + '/api/v1/enriquecimento/retry', { method: 'POST' });
    const d = await r.json();
    if (!d.success) alert('Erro: ' + (d.error?.message || JSON.stringify(d)));
    else { showBanner('↻ Reprocessando ' + (d.message || ''), 'warn'); pollState(); }
  } catch (e) { alert('Erro de rede: ' + e.message); }
}
</script>
</body>
</html>`;
}

// ─── Rota ─────────────────────────────────────────────────────
export const uiRoutes: FastifyPluginAsync = async (app) => {

  app.get('/', async (_req, reply) => {
    reply.redirect('/dashboard');
  });

  // ── GET /dashboard ─────────────────────────────────────────
  app.get('/dashboard', async (_req, reply) => {
    reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
      .header('Pragma', 'no-cache')
      .header('Expires', '0')
      // Permite scripts/estilos inline e conexões SSE ao mesmo servidor
      .header('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src *; img-src 'self' data:;")
      .send(buildDashboardHtml());
  });

  // ── GET /dashboard/state ───────────────────────────────────
  app.get('/dashboard/state', async (_req, reply) => {
    let stats: Record<string, unknown> | null = null;
    try {
      const { rows } = await pool.query(`
        SELECT
          COUNT(e.id)::int                                        AS total_empresas,
          COUNT(pd.instagram_handle)::int                         AS com_handle,
          COUNT(CASE WHEN pd.arq_evidencia = TRUE THEN 1 END)::int AS com_arquitetos
        FROM empresas e
        LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
        WHERE e.deletado_em IS NULL
      `);
      stats = rows[0] ?? null;
    } catch {}

    let login: Record<string, unknown> = { sessionid: false };
    try { login = await statusLogin() as Record<string, unknown>; } catch {}

    reply.send({
      instagram: {
        login,
        progresso: {
          rodando:         progressoIg.rodando,
          pararLote:       progressoIg.pararLote,
          total:           progressoIg.total,
          processados:     progressoIg.processados,
          ok:              progressoIg.ok,
          erros:           progressoIg.erros,
          iniciadoEm:      progressoIg.iniciadoEm,
          historico:       progressoIg.historico,
          ultimasEmpresas: progressoIg.ultimasEmpresas.slice(0, 30),
          empresasComErro: progressoIg.empresasComErro,
        },
      },
      google: {
        progresso: {
          rodando:         progressoGoogle.rodando,
          pararLote:       progressoGoogle.pararLote,
          total:           progressoGoogle.total,
          processados:     progressoGoogle.processados,
          ok:              progressoGoogle.ok,
          erros:           progressoGoogle.erros,
          iniciadoEm:      progressoGoogle.iniciadoEm,
          historico:       progressoGoogle.historico,
          ultimasEmpresas: progressoGoogle.ultimasEmpresas.slice(0, 30),
          empresasComErro: progressoGoogle.empresasComErro,
        },
      },
      stats,
    });
  });

  // ── GET /dashboard/events  (SSE) ───────────────────────────
  app.get('/dashboard/events', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type':      'text/event-stream',
      'Cache-Control':     'no-cache, no-transform',
      'Connection':        'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const buffer = getLogBuffer();
    for (const entry of buffer) {
      reply.raw.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
    }
    reply.raw.write('event: ping\ndata: {}\n\n');

    const onLog = (entry: LogEntry) => {
      if (!reply.raw.destroyed) reply.raw.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
    };
    const onComplete = (data: unknown) => {
      if (!reply.raw.destroyed) reply.raw.write(`event: agent-complete\ndata: ${JSON.stringify(data)}\n\n`);
    };
    logBus.on('log', onLog);
    logBus.on('agent-complete', onComplete);

    const keepalive = setInterval(() => {
      if (!reply.raw.destroyed) reply.raw.write('event: ping\ndata: {}\n\n');
    }, 20_000);

    req.raw.on('close', () => {
      clearInterval(keepalive);
      logBus.off('log', onLog);
      logBus.off('agent-complete', onComplete);
    });

    await new Promise<void>(() => {});
  });
};
