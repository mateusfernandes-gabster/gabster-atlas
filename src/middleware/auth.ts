import type { FastifyRequest, FastifyReply } from 'fastify';
import type { JWTPayload } from '../types/index.js';

// Decorador: verifica se o token JWT é válido
export async function verificarToken(request: FastifyRequest, reply: FastifyReply) {
  try {
    await request.jwtVerify();
  } catch (err) {
    reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Token inválido ou expirado.' } });
  }
}

// Fábrica de middleware de permissão
// Uso: app.addHook('preHandler', requirePermission('empresas', 'editar'))
export function requirePermission(recurso: string, acao: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user as JWTPayload;
    const permissaoNecessaria = `${recurso}:${acao}`;

    if (!user?.permissions?.includes(permissaoNecessaria)) {
      reply.code(403).send({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: `Você não tem permissão para: ${permissaoNecessaria}`,
        },
      });
    }
  };
}

// Verifica se o usuário tem um dos roles
export function requireRole(...roles: string[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user as JWTPayload;
    const temRole = user?.roles?.some((r) => roles.includes(r));

    if (!temRole) {
      reply.code(403).send({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Acesso não autorizado para o seu perfil.',
        },
      });
    }
  };
}
