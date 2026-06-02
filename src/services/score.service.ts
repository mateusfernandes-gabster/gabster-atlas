// ============================================================
// GABSTER ATLAS — Serviço de Score
// ============================================================
import { db } from '../db/index.js';
import { scores, score_config, empresas, presenca_digital, google_data, relacionamentos } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';
import type { Classificacao } from '../types/index.js';

interface ScorePesos {
  estrutura: number;
  digital: number;
  relacionamento: number;
  potencial_gabster: number;
}

// ── Funções auxiliares de sub-score ────────────────────────────

function calcularScoreEstrutura(empresa: Record<string, unknown>): number {
  let score = 0;
  const breakdown: Record<string, number> = {};

  // ── Capital Social (40%) ────────────────────────────────────
  // Gatilho principal: > R$30.000 indica negócio formalizado e capitalizado
  const capital = Number(empresa.capital_social) || 0;
  let capitalScore = 0;
  if      (capital > 500_000) capitalScore = 10;
  else if (capital > 100_000) capitalScore = 9;
  else if (capital >  30_000) capitalScore = 8;  // ← threshold principal
  else if (capital >  10_000) capitalScore = 5;
  else if (capital >       0) capitalScore = 2;
  breakdown.capital_social = capitalScore;
  score += capitalScore * 0.40;

  // ── Porte (35%) ─────────────────────────────────────────────
  // MEI fica fora do ICP primário da Gabster
  const porteMap: Record<string, number> = {
    MEI:    0,   // abaixo do ICP
    ME:     7,   // ← threshold principal
    EPP:    9,
    MEDIO: 10,
    GRANDE: 10,
  };
  const porteScore = porteMap[empresa.porte as string] ?? 0;
  breakdown.porte = porteScore;
  score += porteScore * 0.35;

  // ── Tempo de fundação (25%) ──────────────────────────────────
  // < 2 anos = empresa muito nova, ainda sem histórico
  let tempoScore = 0;
  if (empresa.data_abertura) {
    const anos = (Date.now() - new Date(empresa.data_abertura as string).getTime()) / (1000 * 60 * 60 * 24 * 365);
    if      (anos > 15) tempoScore = 10;
    else if (anos > 10) tempoScore = 9;
    else if (anos >  5) tempoScore = 8;
    else if (anos >  2) tempoScore = 6;  // ← threshold principal
    else                tempoScore = 1;  // < 2 anos: penalidade leve
  }
  breakdown.tempo_fundacao = tempoScore;
  score += tempoScore * 0.25;

  return { score: Math.min(10, Math.max(0, score)), breakdown } as unknown as number;
}

function calcularScoreDigital(pd: Record<string, unknown> | null): number {
  if (!pd) return 0;

  // ── Seguidores: até 4 pontos ────────────────────────────────
  const seg = Number(pd.ig_seguidores) || 0;
  let segPontos = 0;
  if      (seg > 5000) segPontos = 4;
  else if (seg > 3000) segPontos = 3;
  else if (seg > 1000) segPontos = 2;
  else if (seg > 0)    segPontos = 1;
  // Handle mapeado mas dados ainda não coletados (0 posts ou perfil não visitado):
  // garante 1 ponto mínimo — ter Instagram confirmado já é presença digital
  else if (pd.instagram_handle) segPontos = 1;

  // ── Link externo: +1 ponto (domínio próprio, Mercado Livre, WhatsApp, Linktree, etc.)
  // Qualquer link na bio ou perfil indica que a empresa usa ativamente a presença digital
  const dominioPontos = (pd.site_possui || pd.site_url) ? 1 : 0;

  // Total: 0-5 pontos → escala 0-10 para compatibilidade
  return Math.min(10, (segPontos + dominioPontos) * 2);
}

function calcularScoreRelacionamento(
  pd: Record<string, unknown> | null,
  numArquitetos: number
): number {
  let pontos = 0;

  // ── Trabalha com arquitetos: 2,5 pontos ─────────────────────
  if (pd?.arq_evidencia) pontos += 2.5;

  // ── 2 ou mais arquitetos mapeados na tabela: +2,5 pontos ────
  if (numArquitetos >= 2) pontos += 2.5;

  // Total: 0-5 pontos → escala 0-10 para compatibilidade
  return Math.min(10, pontos * 2);
}

function calcularScorePotencial(
  scoreEstrutura: number,
  scoreDigital: number,
  scoreRelacionamento: number
): number {
  let score = 0;
  // Cada sub-score elevado contribui
  if (scoreEstrutura >= 6) score += 2.5;
  if (scoreDigital >= 6) score += 2.5;
  if (scoreRelacionamento >= 7) score += 4;
  // Bônus leve para empresas sem software concorrente identificado (default)
  score += 1;
  return Math.min(10, Math.max(0, score));
}

function determinarClassificacao(scoreGeral: number): Classificacao {
  if (scoreGeral >= 8.5) return 'Referencia';
  if (scoreGeral >= 7.0) return 'Evoluido';
  if (scoreGeral >= 5.0) return 'Estruturado';
  if (scoreGeral >= 3.0) return 'Operacional';
  return 'Pre-historico';
}

// ── Função principal ──────────────────────────────────────────

export async function calcularScore(empresaId: string): Promise<void> {
  // Buscar empresa
  const [empresa] = await db.select().from(empresas).where(eq(empresas.id, empresaId));
  if (!empresa) throw new Error(`Empresa ${empresaId} não encontrada`);

  // Buscar presença digital
  const [pd] = await db.select().from(presenca_digital).where(eq(presenca_digital.empresa_id, empresaId));

  // Buscar relacionamentos
  const rels = await db.select().from(relacionamentos)
    .where(and(eq(relacionamentos.empresa_id, empresaId), eq(relacionamentos.ativo, true)));

  // Pesos fixos — versão atual do algoritmo (70/15/15/0)
  // score_config é ignorado intencionalmente para garantir consistência.
  // Qualquer alteração de pesos deve ser feita aqui e seguida de recálculo em lote.
  const pesos: ScorePesos = {
    estrutura: 0.70, digital: 0.15, relacionamento: 0.15, potencial_gabster: 0.00
  };
  // Mantém referência à config ativa apenas para versao_algoritmo
  const [config] = await db.select().from(score_config).where(eq(score_config.ativo, true));

  // Calcular sub-scores
  const { score: sEstrutura, breakdown: bdEstrutura } = calcularScoreEstrutura(empresa as unknown as Record<string, unknown>) as unknown as { score: number; breakdown: Record<string, number> };
  const sDigital = calcularScoreDigital(pd as unknown as Record<string, unknown> | null);
  const sRelacionamento = calcularScoreRelacionamento(pd as unknown as Record<string, unknown> | null, rels.length);
  const sPotencial = calcularScorePotencial(sEstrutura, sDigital, sRelacionamento);

  const scoreGeral = (
    pesos.estrutura        * sEstrutura      +  // 70% — Capital, Porte, Tempo
    pesos.digital          * sDigital        +  // 15% — Seguidores + Domínio
    pesos.relacionamento   * sRelacionamento    // 15% — Trabalha com arquitetos
    // potencial_gabster: calculado mas não pesa no total (disponível na UI)
  );

  const classificacao = determinarClassificacao(scoreGeral);

  // Desativar score anterior
  await db.update(scores)
    .set({ ativo: false })
    .where(and(eq(scores.empresa_id, empresaId), eq(scores.ativo, true)));

  // Inserir novo score
  await db.insert(scores).values({
    empresa_id:               empresaId,
    versao_algoritmo:         config?.versao || 'v1',
    ativo:                    true,
    score_geral:              scoreGeral.toFixed(2),
    score_estrutura:          sEstrutura.toFixed(2),
    score_digital:            sDigital.toFixed(2),
    score_relacionamento:     sRelacionamento.toFixed(2),
    score_potencial_gabster:  sPotencial.toFixed(2),
    classificacao,
    breakdown: { estrutura: bdEstrutura, digital: {}, relacionamento: {}, potencial: {} },
    pesos_utilizados:         pesos as Record<string, unknown>,
  });

  // Sincroniza icp_score na tabela empresas via SQL raw
  // (icp_score e icp_label não estão no schema Drizzle — db.update() os ignoraria)
  const { pool: rawPool } = await import('../db/index.js');
  await rawPool.query(
    `UPDATE empresas SET icp_score = $1, icp_label = $2, atualizado_em = NOW() WHERE id = $3`,
    [scoreGeral.toFixed(2), classificacao, empresaId],
  );
}
