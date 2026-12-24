import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';

function requireAdminKey(request: any, reply: any) {
  const key = request.headers['x-admin-key'];
  if (key !== (process.env.ADMIN_KEY || 'landfinder-admin')) {
    reply.status(401).send({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

export async function adminRoutes(server: FastifyInstance) {

  // GET /admin/users — list all app users
  server.get('/users', async (request, reply) => {
    if (!requireAdminKey(request, reply)) return;

    const users = await prisma.users.findMany({
      select: {
        id: true, name: true, phone: true, email: true, role: true,
        verification_status: true, verification_tier: true,
        is_suspended: true, phone_verified: true, created_at: true,
      },
      orderBy: { created_at: 'desc' },
    });

    return { users };
  });

  // POST /admin/users/:id/suspend
  server.post<{ Params: { id: string }; Body: { adminName: string } }>(
    '/users/:id/suspend',
    async (request, reply) => {
      if (!requireAdminKey(request, reply)) return;
      const user = await prisma.users.findUnique({ where: { id: request.params.id } });
      if (!user) return reply.status(404).send({ error: 'User not found' });
      if (user.is_suspended) return reply.status(400).send({ error: 'User is already suspended' });

      await prisma.users.update({
        where: { id: request.params.id },
        data: { is_suspended: true, updated_at: new Date() }
      });

      return { success: true, message: `${user.name} has been suspended` };
    }
  );

  // POST /admin/users/:id/activate
  server.post<{ Params: { id: string }; Body: { adminName: string } }>(
    '/users/:id/activate',
    async (request, reply) => {
      if (!requireAdminKey(request, reply)) return;
      const user = await prisma.users.findUnique({ where: { id: request.params.id } });
      if (!user) return reply.status(404).send({ error: 'User not found' });
      if (!user.is_suspended) return reply.status(400).send({ error: 'User is not suspended' });

      await prisma.users.update({
        where: { id: request.params.id },
        data: { is_suspended: false, updated_at: new Date() }
      });

      return { success: true, message: `${user.name} has been activated` };
    }
  );
}
