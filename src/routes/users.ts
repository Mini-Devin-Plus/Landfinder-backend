import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

export async function userRoutes(server: FastifyInstance) {

  // GET /users/me
  server.get('/me', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    return { id: user.id, name: user.name, phone: user.phone, email: user.email, role: user.role, verificationStatus: user.verification_status, verificationTier: user.verification_tier || 'None' };
  });

  interface UpdateUserBody { name?: string; email?: string; }

  // PATCH /users/me
  server.patch<{ Body: UpdateUserBody }>('/me', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const { name, email } = request.body;
    const updated = await prisma.users.update({
      where: { id: user.id },
      data: { ...(name && { name }), ...(email && { email }), updated_at: new Date() }
    });
    return { id: updated.id, name: updated.name, email: updated.email, role: updated.role };
  });
}
