/**
 * GABSTER ATLAS — Log Stream Service
 *
 * Intercepta console.log / warn / error / info e:
 *  1. Mantém um buffer circular das últimas MAX_BUFFER entradas
 *  2. Emite evento 'log' no EventEmitter para SSE subscribers
 *
 * Uso:
 *   import './services/log-stream.service.js'; // import logo no server.ts para garantir patch precoce
 *   import { logBus, getLogBuffer } from './services/log-stream.service.js';
 */

import { EventEmitter } from 'node:events';

// ─── Tipos ────────────────────────────────────────────────────
export type LogLevel = 'log' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id:      number;
  ts:      string;   // ISO string
  level:   LogLevel;
  text:    string;
}

// ─── Config ───────────────────────────────────────────────────
const MAX_BUFFER = 500;

// ─── Estado ───────────────────────────────────────────────────
let _counter = 0;
const _buffer: LogEntry[] = [];
export const logBus = new EventEmitter();
logBus.setMaxListeners(200); // muitos clientes SSE simultâneos

// ─── Helpers ─────────────────────────────────────────────────
function formatArgs(args: unknown[]): string {
  return args
    .map(a => {
      if (a === null) return 'null';
      if (a === undefined) return 'undefined';
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a, null, 0); } catch { return String(a); }
    })
    .join(' ');
}

function emit(level: LogLevel, args: unknown[]): void {
  const entry: LogEntry = {
    id:    ++_counter,
    ts:    new Date().toISOString(),
    level,
    text:  formatArgs(args),
  };

  // Buffer circular
  _buffer.push(entry);
  if (_buffer.length > MAX_BUFFER) _buffer.shift();

  // Notifica SSE listeners
  logBus.emit('log', entry);
}

// ─── Patch console ────────────────────────────────────────────
const _orig = {
  log:   console.log.bind(console),
  info:  console.info.bind(console),
  warn:  console.warn.bind(console),
  error: console.error.bind(console),
};

console.log = (...args: unknown[]) => { _orig.log(...args);   emit('log',   args); };
console.info  = (...args: unknown[]) => { _orig.info(...args);  emit('info',  args); };
console.warn  = (...args: unknown[]) => { _orig.warn(...args);  emit('warn',  args); };
console.error = (...args: unknown[]) => { _orig.error(...args); emit('error', args); };

// ─── API pública ──────────────────────────────────────────────
/** Retorna cópia do buffer atual (ordem cronológica). */
export function getLogBuffer(): LogEntry[] {
  return [..._buffer];
}

/** Limpa o buffer (útil para testes). */
export function clearLogBuffer(): void {
  _buffer.length = 0;
}
