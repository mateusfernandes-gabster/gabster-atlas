// ============================================================
// GABSTER ATLAS — Rota /api/v1/campos
// CRUD de definições de campos personalizados
// ============================================================
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

const campoSchema = z.object({
  nome:      z.string().regex(/^[a-z0-9_]+$/, 'Use apenas letras minúsculas, números e _').max(100),
  label:     z.string().min(1).max(200),
  tipo:      z.enum(['texto', 'numero', 'data', 'booleano', 'url']).default('texto'),
  descricao: z.string().optional(),
});

export const camposRoutes: FastifyPluginAsync = async (app) => {

  // GET /campos — listar todos os campos personalizados
  app.get('/', async (_req, reply) => {
    const { pool } = await import('../db/index.js');
    const result = await pool.query(
      `SELECT id, nome, label, tipo, descricao, criado_em
       FROM campos_customizados
       ORDER BY label ASC`
    );
    reply.send({ success: true, data: result.rows });
  });

  // GET /campos/:id/valores — valores de um campo por empresa (para listagem)
  app.get('/:id/valores', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');
    const result = await pool.query(
      `SELECT ecv.empresa_id, ecv.valor,
              COALESCE(e.nome_fantasia, e.razao_social) AS empresa_nome
       FROM empresa_campo_valor ecv
       JOIN empresas e ON e.id = ecv.empresa_id
       WHERE ecv.campo_id = $1
       ORDER BY empresa_nome`,
      [id]
    );
    reply.send({ success: true, data: result.rows });
  });

  // POST /campos — criar novo campo personalizado
  app.post('/', async (request, reply) => {
    const { pool } = await import('../db/index.js');
    const body = campoSchema.parse(request.body);

    const result = await pool.query(
      `INSERT INTO campos_customizados (nome, label, tipo, descricao)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (nome) DO UPDATE
         SET label = EXCLUDED.label,
             tipo  = EXCLUDED.tipo,
             descricao = EXCLUDED.descricao,
             atualizado_em = NOW()
       RETURNING *`,
      [body.nome, body.label, body.tipo, body.descricao || null]
    );

    reply.code(201).send({ success: true, data: result.rows[0] });
  });

  // PATCH /campos/:id — editar label/tipo/descricao
  app.patch('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');
    const body = campoSchema.partial().parse(request.body);

    const sets: string[] = ['atualizado_em = NOW()'];
    const vals: unknown[] = [];
    let p = 1;
    if (body.label)     { sets.push(`label = $${p++}`);     vals.push(body.label); }
    if (body.tipo)      { sets.push(`tipo = $${p++}`);      vals.push(body.tipo); }
    if (body.descricao) { sets.push(`descricao = $${p++}`); vals.push(body.descricao); }

    vals.push(id);
    const result = await pool.query(
      `UPDATE campos_customizados SET ${sets.join(', ')} WHERE id = $${p} RETURNING *`,
      vals
    );

    if (!result.rows[0]) return reply.code(404).send({ success: false, error: { message: 'Campo não encontrado' } });
    reply.send({ success: true, data: result.rows[0] });
  });

  // DELETE /campos/:id
  app.delete('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');
    await pool.query(`DELETE FROM campos_customizados WHERE id = $1`, [id]);
    reply.send({ success: true });
  });
};
