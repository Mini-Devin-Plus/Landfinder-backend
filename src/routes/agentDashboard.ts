import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

export async function agentDashboardRoutes(server: FastifyInstance) {
  server.get('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;

    if (!['Agent', 'Seller', 'Landlord'].includes(user.role)) {
      return reply.status(403).send({ error: 'Access denied' });
    }

    const [listings, deals] = await Promise.all([
      prisma.properties.findMany({
        where: { agent_id: user.id },
        select: { id: true, verified_status: true },
      }),
      prisma.deals.findMany({
        where: { seller_id: user.id },
        select: {
          id: true, status: true, amount: true, deal_type: true, created_at: true,
          properties: { select: { title: true, location: true } },
          users_deals_buyer_idTousers: { select: { name: true } },
        },
        orderBy: { created_at: 'desc' },
      }),
    ]);

    const listingStats = {
      total: listings.length,
      verified: listings.filter(l => l.verified_status === 'Verified').length,
      pending: listings.filter(l => l.verified_status === 'Pending').length,
      unverified: listings.filter(l => l.verified_status === 'Unverified').length,
    };

    const dealStats = {
      total: deals.length,
      initiated: deals.filter(d => d.status === 'INITIATED').length,
      funded: deals.filter(d => d.status === 'FUNDED').length,
      confirmed: deals.filter(d => d.status === 'CONFIRMED').length,
      completed: deals.filter(d => d.status === 'COMPLETED').length,
      cancelled: deals.filter(d => d.status === 'CANCELLED').length,
      totalValue: deals
        .filter(d => d.status === 'COMPLETED')
        .reduce((sum, d) => sum + parseFloat(d.amount.toString()), 0),
    };

    return {
      listingStats,
      dealStats,
      recentDeals: deals.slice(0, 5),
    };
  });
}
