import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

export async function notificationRoutes(server: FastifyInstance) {

  // GET /notifications/vapid-public-key — public, used by web clients to subscribe
  server.get('/vapid-public-key', async () => ({
    publicKey: process.env.VAPID_PUBLIC_KEY || ''
  }));

  // POST /notifications/register-token
  server.post<{ Body: { token: string; platform?: string } }>(
    '/register-token',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { token, platform = 'expo' } = request.body;
      if (!token) return reply.status(400).send({ error: 'token required' });

      await prisma.push_tokens.upsert({
        where: { user_id_token: { user_id: user.id, token } },
        create: { user_id: user.id, token, platform },
        update: { platform },
      });

      return { success: true };
    }
  );

  // GET /notifications — list for current user, newest first
  server.get('/', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const notifications = await prisma.notifications.findMany({
      where: { user_id: user.id },
      orderBy: { created_at: 'desc' },
      take: 50,
    });
    const unreadCount = notifications.filter(n => !n.is_read).length;
    return { notifications, unreadCount };
  });

  // PATCH /notifications/:id/read
  server.patch<{ Params: { id: string } }>(
    '/:id/read',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const notif = await prisma.notifications.findUnique({ where: { id: request.params.id } });
      if (!notif || notif.user_id !== user.id) return reply.status(404).send({ error: 'Not found' });
      await prisma.notifications.update({ where: { id: request.params.id }, data: { is_read: true } });
      return { success: true };
    }
  );

  // PATCH /notifications/read-all
  server.patch('/read-all', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    await prisma.notifications.updateMany({ where: { user_id: user.id, is_read: false }, data: { is_read: true } });
    return { success: true };
  });
}
