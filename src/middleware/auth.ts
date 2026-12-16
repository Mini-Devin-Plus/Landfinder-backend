import { FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../db/client';

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  const token = request.headers.authorization?.replace('Bearer ', '');
  if (!token) return reply.status(401).send({ error: 'Unauthorized' });

  const session = await prisma.user_sessions.findFirst({
    where: { session_token: token, is_active: true, expires_at: { gt: new Date() } },
    include: { users: true }
  });

  if (!session || !session.users) {
    return reply.status(401).send({ error: 'Invalid or expired session' });
  }

  (request as any).user = session.users;
}
