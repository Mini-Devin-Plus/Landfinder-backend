import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

function generateCode(name: string): string {
  const base = name.replace(/\s+/g, '').toUpperCase().slice(0, 5).padEnd(5, 'X');
  const suffix = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `${base}${suffix}`;
}

export async function referralRoutes(server: FastifyInstance) {

  // GET /referrals/my-code — get or create referral code for current user
  server.get('/my-code', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    let dbUser = await prisma.users.findUnique({ where: { id: user.id }, select: { id: true, name: true, referral_code: true } });

    if (!dbUser!.referral_code) {
      let code = generateCode(dbUser!.name);
      // Ensure uniqueness
      while (await prisma.users.findFirst({ where: { referral_code: code } })) {
        code = generateCode(dbUser!.name);
      }
      dbUser = await prisma.users.update({ where: { id: user.id }, data: { referral_code: code }, select: { id: true, name: true, referral_code: true } });
    }

    return { referralCode: dbUser!.referral_code };
  });

  // GET /referrals/stats — how many people signed up via my code
  server.get('/stats', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const dbUser = await prisma.users.findUnique({ where: { id: user.id }, select: { referral_code: true } });
    if (!dbUser?.referral_code) return { referralCode: null, totalReferrals: 0, referrals: [] };

    const referrals = await prisma.users.findMany({
      where: { referred_by: user.id },
      select: { id: true, name: true, role: true, created_at: true },
      orderBy: { created_at: 'desc' },
    });

    return { referralCode: dbUser.referral_code, totalReferrals: referrals.length, referrals };
  });

  // POST /referrals/apply — apply a referral code at signup (called from auth flow)
  server.post<{ Body: { code: string } }>('/apply', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { code } = request.body;
    if (!code?.trim()) return reply.status(400).send({ error: 'code is required' });

    const referrer = await prisma.users.findFirst({ where: { referral_code: code.trim().toUpperCase() } });
    if (!referrer) return reply.status(404).send({ error: 'Invalid referral code' });
    if (referrer.id === user.id) return reply.status(400).send({ error: 'Cannot use your own referral code' });

    const current = await prisma.users.findUnique({ where: { id: user.id }, select: { referred_by: true } });
    if (current?.referred_by) return reply.status(400).send({ error: 'Referral code already applied' });

    await prisma.users.update({ where: { id: user.id }, data: { referred_by: referrer.id } });
    return { success: true, referrerName: referrer.name };
  });
}
