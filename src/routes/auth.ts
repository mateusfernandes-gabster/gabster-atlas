import type { FastifyPluginAsync } from 'fastify';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { usuarios, usuario_roles, roles, role_permissions, permissions, refresh_tokens } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';

const loginSchema = z.object({
  email: z.string().email(),
  senha: z.string().min(6),
});

export const authRoutes: FastifyPluginAsync = async (app) => {

  // POST /auth/login
  app.post('/login', async (request, reply) => {
    const body = loginSchema.parse(request.body);

    const [usuario] = await db.select().from(usuarios).where(eq(usuarios.email, body.email));
    if (!usuario || !usuario.ativo) {
      return reply.code(401).send({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Email ou senha inválidos.' } });
    }

    const senhaValida = await bcrypt.compare(body.senha, usuario.senha_hash);
    if (!senhaValida) {
      return reply.code(401).send({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Email ou senha inválidos.' } });
    }

    // Buscar roles e permissões
    const rolesResult = await db
      .select({ role_nome: roles.nome, perm_recurso: permissions.recurso, perm_acao: permissions.acao })
      .from(usuario_roles)
      .innerJoin(roles, eq(roles.id, usuario_roles.role_id))
      .innerJoin(role_permissions, eq(role_permissions.role_id, roles.id))
      .innerJoin(permissions, eq(permissions.id, role_permissions.permission_id))
      .where(eq(usuario_roles.usuario_id, usuario.id));

    const userRoles = [...new Set(rolesResult.map(r => r.role_nome))];
    const userPermissions = [...new Set(rolesResult.map(r => `${r.perm_recurso}:${r.perm_acao}`))];

    const token = app.jwt.sign({
      sub: usuario.id,
      email: usuario.email,
      nome: usuario.nome,
      roles: userRoles,
      permissions: userPermissions,
    });

    // Atualizar último login
    await db.update(usuarios).set({ ultimo_login: new Date() }).where(eq(usuarios.id, usuario.id));

    reply.send({
      success: true,
      data: {
        token,
        usuario: { id: usuario.id, email: usuario.email, nome: usuario.nome, roles: userRoles },
      },
    });
  });

  // GET /auth/me
  app.get('/me', {
    preHandler: async (req, rep) => {
      try { await req.jwtVerify(); } catch { rep.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Token inválido.' } }); }
    }
  }, async (request, reply) => {
    reply.send({ success: true, data: request.user });
  });

  // POST /auth/logout
  app.post('/logout', async (request, reply) => {
    reply.send({ success: true });
  });
};
