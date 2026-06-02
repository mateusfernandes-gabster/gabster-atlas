/**
 * GET /api/v1/network
 *
 * Retorna o grafo de relacionamentos marcenaria ↔ arquiteto.
 * Cada nó é uma empresa (marcenaria) ou pessoa (arquiteto).
 * Cada aresta é um relacionamento com tipo e intensidade.
 *
 * Query params:
 *   segmento?   filtra empresas por segmento (default: todos)
 *   uf?         filtra por UF
 *   tipo?       tipo de relacionamento: 'indicio' | 'parceria_confirmada' | todos
 *   min_intensidade?  intensidade mínima (0-10, default: 0)
 *   limite_nos? máximo de nós retornados (default: 200)
 */

import type { FastifyInstance } from 'fastify';
import { pool } from '../db/index.js';

export default async function networkRoutes(app: FastifyInstance) {

  // ── GET /network ───────────────────────────────────────────
  app.get('/', async (request, reply) => {
    const q = request.query as Record<string, string>;
    const segmento       = q.segmento   || null;
    const uf             = q.uf         || null;
    const tipo           = q.tipo       || null;
    const minIntensidade = parseInt(q.min_intensidade || '0', 10);
    const limiteNos      = Math.min(500, parseInt(q.limite_nos || '200', 10));

    const params: unknown[] = [minIntensidade];
    const conditions: string[] = ['r.intensidade >= $1', 'r.ativo = TRUE'];

    if (segmento) { params.push(segmento); conditions.push(`e.segmento = $${params.length}`); }
    if (uf)       { params.push(uf);        conditions.push(`e.uf = $${params.length}`); }
    if (tipo)     { params.push(tipo);       conditions.push(`r.tipo = $${params.length}`); }

    const where = conditions.join(' AND ');

    // Busca relacionamentos com dados das empresas e arquitetos
    const { rows } = await pool.query(`
      SELECT
        e.id                  AS marcenaria_id,
        COALESCE(e.nome_fantasia, e.razao_social) AS marcenaria_nome,
        e.municipio           AS marcenaria_cidade,
        e.uf                  AS marcenaria_uf,
        e.segmento            AS marcenaria_segmento,
        pd.ig_seguidores      AS marcenaria_seguidores,
        p.id                  AS arquiteto_id,
        p.nome                AS arquiteto_nome,
        p.instagram_url       AS arquiteto_ig,
        p.confianca           AS arquiteto_confianca,
        r.tipo                AS rel_tipo,
        r.intensidade         AS rel_intensidade,
        r.evidencias          AS rel_evidencias,
        r.primeira_evidencia  AS rel_primeira,
        r.ultima_evidencia    AS rel_ultima
      FROM relacionamentos r
      JOIN empresas e   ON e.id = r.empresa_id   AND e.deletado_em IS NULL
      JOIN pessoas  p   ON p.id = r.arquiteto_id AND p.deletado_em IS NULL
      LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
      WHERE ${where}
      ORDER BY r.intensidade DESC, r.ultima_evidencia DESC
      LIMIT ${limiteNos * 5}
    `, params);

    if (rows.length === 0) {
      return reply.send({ success: true, data: { nos: [], arestas: [], stats: { total_marcenarias: 0, total_arquitetos: 0, total_relacionamentos: 0 } } });
    }

    // Monta grafo: nós únicos + arestas
    const marcenariasMap = new Map<string, object>();
    const arquitetosMap  = new Map<string, object>();
    const arestas: object[] = [];

    for (const r of rows) {
      if (!marcenariasMap.has(r.marcenaria_id)) {
        marcenariasMap.set(r.marcenaria_id, {
          id:         r.marcenaria_id,
          tipo:       'marcenaria',
          nome:       r.marcenaria_nome,
          cidade:     r.marcenaria_cidade,
          uf:         r.marcenaria_uf,
          segmento:   r.marcenaria_segmento,
          seguidores: r.marcenaria_seguidores,
        });
      }

      const arqId = r.arquiteto_id;
      if (!arquitetosMap.has(arqId)) {
        arquitetosMap.set(arqId, {
          id:         arqId,
          tipo:       'arquiteto',
          nome:       r.arquiteto_nome,
          instagram:  r.arquiteto_ig?.replace('https://www.instagram.com/', '').replace('/', '') || null,
          confianca:  r.arquiteto_confianca,
        });
      }

      arestas.push({
        origem:      r.marcenaria_id,
        destino:     arqId,
        tipo:        r.rel_tipo,
        intensidade: r.rel_intensidade,
        evidencias:  r.rel_evidencias,
        primeira:    r.rel_primeira,
        ultima:      r.rel_ultima,
      });
    }

    // Limita nós totais
    const marcenarias = [...marcenariasMap.values()].slice(0, limiteNos);
    const marcenariasIds = new Set(marcenarias.map((m: any) => m.id));
    const aretasFiltradas = arestas.filter((a: any) => marcenariasIds.has(a.origem));
    const arqIdsNecessarios = new Set(aretasFiltradas.map((a: any) => a.destino));
    const arquitetos = [...arquitetosMap.values()].filter((a: any) => arqIdsNecessarios.has(a.id));

    // Stats agregadas por arquiteto (quantas marcenarias atende)
    const arqStats = new Map<string, number>();
    for (const a of aretasFiltradas as any[]) {
      arqStats.set(a.destino, (arqStats.get(a.destino) || 0) + 1);
    }
    const arquitetosComStats = arquitetos.map((a: any) => ({
      ...a,
      total_marcenarias: arqStats.get(a.id) || 0,
    }));

    // Stats por marcenaria (quantos arquitetos atende)
    const marcStats = new Map<string, number>();
    for (const a of aretasFiltradas as any[]) {
      marcStats.set(a.origem, (marcStats.get(a.origem) || 0) + 1);
    }
    const marcenariasComStats = marcenarias.map((m: any) => ({
      ...m,
      total_arquitetos: marcStats.get(m.id) || 0,
    }));

    reply.send({
      success: true,
      data: {
        nos: [...marcenariasComStats, ...arquitetosComStats],
        arestas: aretasFiltradas,
        stats: {
          total_marcenarias:    marcenariasComStats.length,
          total_arquitetos:     arquitetosComStats.length,
          total_relacionamentos: aretasFiltradas.length,
          top_arquitetos: arquitetosComStats
            .sort((a: any, b: any) => b.total_marcenarias - a.total_marcenarias)
            .slice(0, 10),
          top_marcenarias: marcenariasComStats
            .sort((a: any, b: any) => b.total_arquitetos - a.total_arquitetos)
            .slice(0, 10),
        },
      },
    });
  });

  // ── GET /network/arquiteto/:handle ─────────────────────────
  // Perfil de um arquiteto: com quais marcenarias trabalha
  app.get('/arquiteto/:handle', async (request, reply) => {
    const { handle } = request.params as { handle: string };
    const igUrl = `https://www.instagram.com/${handle.replace(/^@/, '')}/`;

    const { rows } = await pool.query(`
      SELECT
        p.id, p.nome, p.instagram_url, p.confianca,
        COUNT(DISTINCT r.empresa_id)::int AS total_marcenarias,
        json_agg(json_build_object(
          'id',        e.id,
          'nome',      COALESCE(e.nome_fantasia, e.razao_social),
          'cidade',    e.municipio,
          'uf',        e.uf,
          'tipo_rel',  r.tipo,
          'intensidade', r.intensidade
        ) ORDER BY r.intensidade DESC) AS marcenarias
      FROM pessoas p
      JOIN relacionamentos r ON r.arquiteto_id = p.id AND r.ativo = TRUE
      JOIN empresas e ON e.id = r.empresa_id AND e.deletado_em IS NULL
      WHERE p.instagram_url = $1 AND p.deletado_em IS NULL
      GROUP BY p.id
    `, [igUrl]);

    if (!rows[0]) {
      return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Arquiteto não encontrado.' } });
    }

    reply.send({ success: true, data: rows[0] });
  });

  // ── GET /network/marcenaria/:id ─────────────────────────────
  // Perfil de uma marcenaria: com quais arquitetos trabalha
  app.get('/marcenaria/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const { rows } = await pool.query(`
      SELECT
        p.id, p.nome, p.instagram_url, p.confianca,
        r.tipo, r.intensidade, r.evidencias,
        r.primeira_evidencia, r.ultima_evidencia
      FROM relacionamentos r
      JOIN pessoas p ON p.id = r.arquiteto_id AND p.deletado_em IS NULL
      WHERE r.empresa_id = $1 AND r.ativo = TRUE
      ORDER BY r.intensidade DESC, r.ultima_evidencia DESC
    `, [id]);

    reply.send({
      success: true,
      data: {
        total: rows.length,
        arquitetos: rows.map(r => ({
          id:         r.id,
          nome:       r.nome,
          instagram:  r.instagram_url?.replace('https://www.instagram.com/', '').replace('/', '') || null,
          confianca:  r.confianca,
          tipo_rel:   r.tipo,
          intensidade: r.intensidade,
          evidencias: r.evidencias,
          primeira:   r.primeira_evidencia,
          ultima:     r.ultima_evidencia,
        })),
      },
    });
  });
}
