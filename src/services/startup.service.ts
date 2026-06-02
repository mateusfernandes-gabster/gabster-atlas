/**
 * GABSTER ATLAS — Serviço de Inicialização
 *
 * Executado após o servidor subir. Roda em background sem bloquear
 * nenhuma rota. Por padrão só processa empresas SEM score ativo
 * (as que já têm score permanecem intactas).
 *
 * Variáveis de ambiente:
 *   SKIP_SCORE_WARMUP=true   → desativa o recálculo no boot (útil em dev)
 *   SCORE_WARMUP_LOTE=30     → tamanho do lote paralelo (default: 20)
 */

import { pool } from '../db/index.js';
import { calcularScore } from './score.service.js';

const LOTE = Math.max(1, Number(process.env.SCORE_WARMUP_LOTE) || 20);

export async function inicializarScores(): Promise<void> {
  if (process.env.SKIP_SCORE_WARMUP === 'true') {
    console.log('[startup] ⏭  Recálculo de scores desativado (SKIP_SCORE_WARMUP=true)');
    return;
  }

  // Buscar empresas ativas sem score calculado
  const { rows } = await pool.query<{ id: string; nome: string }>(`
    SELECT e.id, COALESCE(e.nome_fantasia, e.razao_social) AS nome
    FROM empresas e
    WHERE e.deletado_em IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM scores s
        WHERE s.empresa_id = e.id AND s.ativo = TRUE
      )
    ORDER BY e.criado_em DESC
  `);

  const total = rows.length;

  if (total === 0) {
    console.log('[startup] ✅ Todos os scores já estão calculados.');
    return;
  }

  console.log(`[startup] 🔄 ${total} empresa(s) sem score — calculando em background (lotes de ${LOTE})...`);

  const startedAt = Date.now();
  let ok = 0;
  let erros = 0;

  for (let i = 0; i < rows.length; i += LOTE) {
    const lote = rows.slice(i, i + LOTE);

    await Promise.all(lote.map(async ({ id, nome }) => {
      try {
        await calcularScore(id);
        ok++;
      } catch (e) {
        erros++;
        // Só loga erros, não interrompe o processo
        console.warn(`[startup] ✗ ${nome}: ${(e as Error).message}`);
      }
    }));

    // Log de progresso a cada 5% ou a cada 1000 empresas
    const processed = Math.min(i + LOTE, total);
    if (processed % 1000 < LOTE || processed === total) {
      const pct = ((processed / total) * 100).toFixed(0);
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
      console.log(`[startup] scores ${pct.padStart(3)}% — ${processed}/${total} | ✓ ${ok} | ✗ ${erros} | ${elapsed}s`);
    }
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[startup] ✅ Scores concluídos em ${elapsed}s — ✓ ${ok} sucesso | ✗ ${erros} erro(s)`);
}
