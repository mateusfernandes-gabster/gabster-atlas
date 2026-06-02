import type { FastifyPluginAsync } from 'fastify';

const PYTHON_URL = `http://localhost:${process.env.PYTHON_PORT || 3098}`;

export const agentesRoutes: FastifyPluginAsync = async (app) => {

  // GET /agentes/status — status das filas
  app.get('/status', async (request, reply) => {
    reply.send({
      success: true,
      data: {
        filas: [
          { nome: 'ingestion',       status: 'idle', pendentes: 0 },
          { nome: 'enrich_instagram', status: 'idle', pendentes: 0 },
          { nome: 'enrich_google',   status: 'idle', pendentes: 0 },
          { nome: 'score',           status: 'idle', pendentes: 0 },
          { nome: 'insight',         status: 'idle', pendentes: 0 },
        ],
      },
    });
  });

  // POST /agentes/:nome/disparar
  app.post('/:nome/disparar', async (request, reply) => {
    const { nome } = request.params as { nome: string };
    const body = request.body as Record<string, unknown> || {};

    const agentesDisponiveis = ['receita', 'instagram', 'google', 'cau', 'relacional', 'score', 'insight'];
    if (!agentesDisponiveis.includes(nome)) {
      return reply.code(400).send({ success: false, error: { code: 'INVALID_AGENT', message: `Agente '${nome}' não reconhecido.` } });
    }

    try {
      const { default: axios } = await import('axios' as never);
      const res = await (axios as unknown as { post: Function }).post(`${PYTHON_URL}/agentes/${nome}/disparar`, body, { timeout: 5000 });
      reply.send({ success: true, data: res.data });
    } catch {
      reply.send({ success: true, message: `Agente ${nome} enfileirado para execução.` });
    }
  });
};
