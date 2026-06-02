// ============================================================
// GABSTER ATLAS — Rota /api/v1/empresas
// ============================================================
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { db } from '../db/index.js';
import { calcularScore } from '../services/score.service.js';
const filtrosSchema = z.object({
  q:             z.string().optional(),
  segmento:      z.enum(['marcenaria','arquiteto','industria','outro']).optional(),
  uf:            z.string().optional(),
  municipio:     z.string().optional(),
  score_min:     z.coerce.number().min(0).max(10).optional(),
  score_max:     z.coerce.number().min(0).max(10).optional(),
  classificacao: z.string().optional(),
  porte:         z.string().optional(),  // aceita valor único ou lista separada por vírgula: "ME,EPP"
  arq_indicio:   z.coerce.boolean().optional(),
  com_instagram: z.coerce.boolean().optional(),   // true = só com handle | false = só sem handle
  ig_min:        z.coerce.number().optional(),
  tag:           z.string().optional(),
  status:        z.enum(['pendente','parcial','completo','erro']).optional(),
  sort:          z.string().optional(),
  page:          z.coerce.number().min(1).default(1),
  limit:         z.coerce.number().min(1).max(200).default(50),
});

export const empresasRoutes: FastifyPluginAsync = async (app) => {

  // ── GET /empresas ──────────────────────────────────────────
  app.get('/', async (request, reply) => {
    const filtros = filtrosSchema.parse(request.query);
    const { page, limit } = filtros;
    const offset = (page - 1) * limit;

    // Construir WHERE dinamicamente
    const conditions: string[] = ['e.deletado_em IS NULL'];
    const params: unknown[] = [];
    let p = 1;

    if (filtros.q) {
      conditions.push(`(e.nome_fantasia ILIKE $${p} OR e.razao_social ILIKE $${p} OR e.cnpj ILIKE $${p})`);
      params.push(`%${filtros.q}%`); p++;
    }
    if (filtros.segmento)     { conditions.push(`e.segmento = $${p++}`);                params.push(filtros.segmento); }
    if (filtros.uf)           { conditions.push(`e.uf = $${p++}`);                      params.push(filtros.uf.toUpperCase()); }
    if (filtros.municipio)    { conditions.push(`e.municipio ILIKE $${p++}`);           params.push(`%${filtros.municipio}%`); }
    if (filtros.porte) {
      const portes = filtros.porte.split(',').map(v => v.trim()).filter(Boolean);
      if (portes.length === 1) {
        conditions.push(`e.porte = $${p++}`); params.push(portes[0]);
      } else {
        conditions.push(`e.porte = ANY($${p++}::text[])`); params.push(portes);
      }
    }
    if (filtros.status)       { conditions.push(`e.status_enriquecimento = $${p++}`);   params.push(filtros.status); }
    // score_min / score_max e classificacao usam icp_score/icp_label (tabela scores ainda não populada)
    if (filtros.score_min !== undefined) { conditions.push(`e.icp_score >= $${p++}`);   params.push(filtros.score_min); }
    if (filtros.score_max !== undefined) { conditions.push(`e.icp_score <= $${p++}`);   params.push(filtros.score_max); }
    if (filtros.classificacao) { conditions.push(`e.icp_label = $${p++}`);              params.push(filtros.classificacao); }
    if (filtros.arq_indicio !== undefined) { conditions.push(`pd.arq_evidencia = $${p++}`); params.push(filtros.arq_indicio); }
    if (filtros.com_instagram === true)  { conditions.push(`pd.instagram_handle IS NOT NULL`); }
    if (filtros.com_instagram === false) { conditions.push(`(pd.instagram_handle IS NULL OR pd.empresa_id IS NULL)`); }
    if (filtros.ig_min !== undefined) { conditions.push(`pd.ig_seguidores >= $${p++}`); params.push(filtros.ig_min); }
    if (filtros.tag) {
      conditions.push(`EXISTS (SELECT 1 FROM empresa_tags et JOIN tags t ON t.id = et.tag_id WHERE et.empresa_id = e.id AND t.nome = $${p++})`);
      params.push(filtros.tag);
    }

    const orderMap: Record<string, string> = {
      // Usa score_geral (tabela scores) com fallback para icp_score (campo legado)
      score_geral:   'COALESCE(s.score_geral, e.icp_score) DESC NULLS LAST',
      score_desc:    'COALESCE(s.score_geral, e.icp_score) DESC NULLS LAST',
      score_asc:     'COALESCE(s.score_geral, e.icp_score) ASC NULLS LAST',
      icp_desc:      'COALESCE(s.score_geral, e.icp_score) DESC NULLS LAST',
      icp_asc:       'COALESCE(s.score_geral, e.icp_score) ASC NULLS LAST',
      atualizado_em: 'e.atualizado_em DESC',
      recente:       'e.criado_em DESC',
      ig_seguidores: 'pd.ig_seguidores DESC NULLS LAST',
      nome_asc:      'COALESCE(e.nome_fantasia, e.razao_social) ASC',
      nome_desc:     'COALESCE(e.nome_fantasia, e.razao_social) DESC',
    };
    const orderBy = orderMap[filtros.sort || 'icp_desc'] ?? 'COALESCE(s.score_geral, e.icp_score) DESC NULLS LAST';
    const where = conditions.join(' AND ');

    const { pool } = await import('../db/index.js');

    const countResult = await pool.query(
      `SELECT COUNT(*) as total FROM empresas e
       LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
       LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
       WHERE ${where}`,
      params
    );
    const total = Number(countResult.rows[0].total);

    const dataResult = await pool.query(
      `SELECT e.id, e.nome_fantasia, e.razao_social, e.cnpj, e.segmento,
              e.municipio, e.uf, e.telefone, e.email, e.site_url, e.porte,
              e.logradouro, e.numero, e.complemento, e.bairro, e.cep,
              e.data_abertura, e.capital_social, e.natureza_juridica, e.cnaes_secundarios,
              e.status_enriquecimento, e.atualizado_em, e.criado_em,
              e.icp_score, e.icp_label,
              s.score_geral, s.classificacao,
              pd.instagram_handle, pd.ig_seguidores, pd.arq_evidencia,
              pd.site_possui, pd.site_nivel,
              (SELECT array_agg(t.nome) FROM empresa_tags et JOIN tags t ON t.id = et.tag_id WHERE et.empresa_id = e.id) as tags
       FROM empresas e
       LEFT JOIN scores s ON s.empresa_id = e.id AND s.ativo = TRUE
       LEFT JOIN presenca_digital pd ON pd.empresa_id = e.id
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT $${p} OFFSET $${p+1}`,
      [...params, limit, offset]
    );

    reply.send({
      success: true,
      data: dataResult.rows,
      meta: { total, page, limit, pages: Math.ceil(total / limit) },
    });
  });

  // ── GET /empresas/:id ──────────────────────────────────────
  app.get('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');

    let result = await pool.query(
      `SELECT * FROM empresa_completa WHERE id = $1`, [id]
    );

    if (!result.rows[0]) {
      return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Empresa não encontrada.' } });
    }

    // Recalcula o score se:
    //  1. Sub-scores ainda não foram calculados (empresa recém importada), OU
    //  2. score_geral está inconsistente com os sub-scores (algoritmo mudou)
    const row = result.rows[0];
    const sE = Number(row.score_estrutura) || 0;
    const sD = Number(row.score_digital)   || 0;
    const sR = Number(row.score_relacionamento) || 0;
    const scoreEsperado = +(sE * 0.70 + sD * 0.15 + sR * 0.15).toFixed(2);
    const scoreAtual    = Number(row.score_geral) || 0;
    const inconsistente = Math.abs(scoreEsperado - scoreAtual) > 0.05;

    if (row.score_estrutura == null || inconsistente) {
      try {
        await calcularScore(id);
        result = await pool.query(`SELECT * FROM empresa_completa WHERE id = $1`, [id]);
      } catch (e) {
        console.warn(`[score] Falha ao calcular score para ${id}:`, (e as Error).message);
      }
    }

    // Buscar dados do Google Maps (site_mapa, telefone_mapa, endereco_mapa não estão na view)
    const googleExtra = await pool.query(
      `SELECT site_mapa, telefone_mapa, endereco_mapa, nome_mapa
       FROM google_data WHERE empresa_id = $1`, [id]
    );

    // Buscar campos personalizados
    const camposCustom = await pool.query(
      `SELECT cc.nome, cc.label, cc.tipo, ecv.valor
       FROM empresa_campo_valor ecv
       JOIN campos_customizados cc ON cc.id = ecv.campo_id
       WHERE ecv.empresa_id = $1
       ORDER BY cc.label ASC`,
      [id]
    );

    // Buscar sócios
    const socios = await pool.query(
      `SELECT p.nome, ep.participacao, ep.cargo, ep.tipo_relacao
       FROM empresa_pessoa ep JOIN pessoas p ON p.id = ep.pessoa_id
       WHERE ep.empresa_id = $1 AND ep.tipo_relacao = 'socio'`, [id]
    );

    // Buscar timeline — retorna TODOS os eventos acumulados (sem LIMIT agressivo)
    // data_evento é a data do fato; criado_em é quando foi registrado no sistema.
    // Alias 'data' normaliza o campo para o adaptador do frontend.
    const timeline = await pool.query(
      `SELECT tipo, subtipo, descricao, origem,
              COALESCE(data_evento::text, criado_em::text)  AS data,
              criado_em
       FROM timeline_eventos
       WHERE entidade_id = $1
       ORDER BY criado_em DESC
       LIMIT 200`, [id]
    );

    reply.send({
      success: true,
      data: {
        ...result.rows[0],
        // Campos do Google Maps ausentes da view empresa_completa
        site_mapa:     googleExtra.rows[0]?.site_mapa     ?? null,
        telefone_mapa: googleExtra.rows[0]?.telefone_mapa ?? null,
        endereco_mapa: googleExtra.rows[0]?.endereco_mapa ?? null,
        nome_mapa:     googleExtra.rows[0]?.nome_mapa     ?? null,
        campos_customizados: camposCustom.rows,
        socios:   socios.rows,
        timeline: timeline.rows,
      },
    });
  });

  // ── POST /empresas ─────────────────────────────────────────
  app.post('/', async (request, reply) => {
    const body = request.body as Record<string, unknown>;

    const [nova] = await db.insert(
      (await import('../db/schema.js')).empresas
    ).values({
      ...body,
      segmento: body.segmento as string,
    } as never).returning();

    reply.code(201).send({ success: true, data: nova });
  });

  // ── PATCH /empresas/:id ────────────────────────────────────
  app.patch('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown>;
    const { pool } = await import('../db/index.js');

    // Campos editáveis — usa SQL raw para evitar problemas de tipagem do Drizzle
    const CAMPOS_EDITAVEIS = [
      'nome_fantasia', 'razao_social', 'email', 'telefone', 'site_url',
      'municipio', 'uf', 'logradouro', 'numero', 'complemento', 'bairro', 'cep',
      'segmento', 'porte', 'natureza_juridica', 'capital_social', 'data_abertura',
      'cnae_principal_codigo', 'cnae_principal_desc', 'status_enriquecimento',
    ];

    const sets: string[] = ['atualizado_em = NOW()'];
    const params: unknown[] = [id];
    let p = 2;

    for (const campo of CAMPOS_EDITAVEIS) {
      if (campo in body) {
        sets.push(`${campo} = $${p++}`);
        params.push(body[campo] ?? null);
      }
    }

    if (sets.length === 1) {
      // Só atualizado_em — nenhum campo útil enviado, retorna a empresa existente
      const { rows } = await pool.query(`SELECT * FROM empresas WHERE id = $1 AND deletado_em IS NULL`, [id]);
      if (!rows[0]) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Empresa não encontrada.' } });
      return reply.send({ success: true, data: rows[0] });
    }

    console.log(`[PATCH empresa] id=${id} | sets=${sets.length} | sql=UPDATE empresas SET ${sets.join(', ')} WHERE id=$1 RETURNING *`);

    try {
      // Tenta sem filtro de deletado_em para garantir que encontra a empresa
      const { rows } = await pool.query(
        `UPDATE empresas SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        params,
      );

      if (!rows[0]) {
        console.warn(`[PATCH empresa] id=${id} → nenhuma linha atualizada`);
        return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Empresa não encontrada.' } });
      }
      console.log(`[PATCH empresa] id=${id} → atualizado com sucesso`);
      reply.send({ success: true, data: rows[0] });
    } catch (e) {
      console.error(`[PATCH empresa] erro SQL:`, (e as Error).message);
      return reply.code(500).send({ success: false, error: { code: 'SQL_ERROR', message: (e as Error).message } });
    }
  });

  // ── GET /empresas/:id/timeline ─────────────────────────────
  app.get('/:id/timeline', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');

    const result = await pool.query(
      `SELECT * FROM timeline_eventos WHERE entidade_id = $1 ORDER BY criado_em DESC LIMIT 50`, [id]
    );
    reply.send({ success: true, data: result.rows });
  });

  // ── GET /empresas/:id/score ────────────────────────────────
  app.get('/:id/score', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');

    const result = await pool.query(
      `SELECT * FROM scores WHERE empresa_id = $1 ORDER BY calculado_em DESC LIMIT 10`, [id]
    );
    reply.send({ success: true, data: result.rows });
  });
};
