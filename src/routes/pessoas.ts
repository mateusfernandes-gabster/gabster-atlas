import type { FastifyPluginAsync } from 'fastify';

export const pessoasRoutes: FastifyPluginAsync = async (app) => {

  app.get('/', async (request, reply) => {
    const { tipo, q, page = '1', limit = '50' } = request.query as Record<string, string>;
    const { pool } = await import('../db/index.js');

    const conditions = ['deletado_em IS NULL'];
    const params: unknown[] = [];
    let p = 1;
    if (tipo) { conditions.push(`tipo = $${p++}`); params.push(tipo); }
    if (q)    { conditions.push(`nome ILIKE $${p++}`); params.push(`%${q}%`); }

    const offset = (Number(page) - 1) * Number(limit);
    const result = await pool.query(
      `SELECT * FROM pessoas WHERE ${conditions.join(' AND ')} ORDER BY nome LIMIT $${p} OFFSET $${p+1}`,
      [...params, Number(limit), offset]
    );
    reply.send({ success: true, data: result.rows });
  });

  app.get('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { pool } = await import('../db/index.js');

    const [pessoa, empresas] = await Promise.all([
      pool.query(`SELECT * FROM pessoas WHERE id = $1 AND deletado_em IS NULL`, [id]),
      pool.query(`
        SELECT e.id, e.nome_fantasia, e.municipio, e.uf, ep.tipo_relacao, ep.participacao
        FROM empresa_pessoa ep JOIN empresas e ON e.id = ep.empresa_id
        WHERE ep.pessoa_id = $1 AND e.deletado_em IS NULL
      `, [id]),
    ]);

    if (!pessoa.rows[0]) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Pessoa não encontrada.' } });
    reply.send({ success: true, data: { ...pessoa.rows[0], empresas: empresas.rows } });
  });
};
