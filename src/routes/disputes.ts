import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import { notify } from '../services/NotificationService';

export async function disputeRoutes(server: FastifyInstance) {

  // POST /disputes/:dealId — raise a dispute (buyer or seller, FUNDED or CONFIRMED only)
  server.post<{ Params: { dealId: string }; Body: { reason: string } }>(
    '/:dealId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { reason } = request.body;
      if (!reason?.trim()) return reply.status(400).send({ error: 'reason is required' });

      const deal = await prisma.deals.findUnique({ where: { id: request.params.dealId } });
      if (!deal) return reply.status(404).send({ error: 'Deal not found' });
      if (deal.buyer_id !== user.id && deal.seller_id !== user.id) return reply.status(403).send({ error: 'Access denied' });
      if (!['FUNDED', 'CONFIRMED'].includes(deal.status || '')) {
        return reply.status(400).send({ error: 'Disputes can only be raised on FUNDED or CONFIRMED deals' });
      }

      const existing = await prisma.deal_disputes.findFirst({
        where: { deal_id: deal.id, status: 'OPEN' }
      });
      if (existing) return reply.status(409).send({ error: 'An open dispute already exists for this deal' });

      const dispute = await prisma.deal_disputes.create({
        data: { deal_id: deal.id, raised_by: user.id, reason: reason.trim() }
      });

      // Move deal to DISPUTED
      await prisma.deals.update({ where: { id: deal.id }, data: { status: 'DISPUTED', updated_at: new Date() } });

      // Notify the other party
      const otherId = deal.buyer_id === user.id ? deal.seller_id : deal.buyer_id;
      if (otherId) {
        notify({ userId: otherId, title: 'Dispute Raised', body: `A dispute has been raised on your deal. Our team will review it shortly.`, type: 'deal_update', data: { dealId: deal.id } }).catch(() => {});
      }

      return { success: true, dispute };
    }
  );

  // GET /disputes — admin: list all disputes
  server.get('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    if (!['ADMIN', 'SENIOR_ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
      return reply.status(403).send({ error: 'Admin only' });
    }
    const disputes = await prisma.deal_disputes.findMany({
      orderBy: { created_at: 'desc' },
      include: {
        deals: {
          select: {
            id: true, amount: true, deal_type: true,
            properties: { select: { title: true, location: true } },
            users_deals_buyer_idTousers: { select: { id: true, name: true, phone: true } },
            users_deals_seller_idTousers: { select: { id: true, name: true, phone: true } },
          }
        },
        users: { select: { id: true, name: true, phone: true } }
      }
    });
    return { disputes };
  });

  // PATCH /disputes/:id/resolve — admin resolves a dispute
  server.patch<{ Params: { id: string }; Body: { resolution: string; outcome: 'BUYER_WIN' | 'SELLER_WIN' | 'CANCELLED' } }>(
    '/:id/resolve',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      if (!['ADMIN', 'SENIOR_ADMIN', 'SUPER_ADMIN'].includes(user.role)) {
        return reply.status(403).send({ error: 'Admin only' });
      }
      const { resolution, outcome } = request.body;
      if (!resolution?.trim() || !outcome) return reply.status(400).send({ error: 'resolution and outcome are required' });

      const dispute = await prisma.deal_disputes.findUnique({ where: { id: request.params.id } });
      if (!dispute) return reply.status(404).send({ error: 'Dispute not found' });
      if (dispute.status !== 'OPEN') return reply.status(400).send({ error: 'Dispute is already resolved' });

      const newDealStatus = outcome === 'CANCELLED' ? 'CANCELLED' : 'COMPLETED';

      await Promise.all([
        prisma.deal_disputes.update({
          where: { id: dispute.id },
          data: { status: 'RESOLVED', resolution: resolution.trim(), resolved_by: user.name, resolved_at: new Date() }
        }),
        prisma.deals.update({
          where: { id: dispute.deal_id },
          data: { status: newDealStatus, updated_at: new Date() }
        }),
      ]);

      // Notify both parties
      const deal = await prisma.deals.findUnique({ where: { id: dispute.deal_id } });
      const msg = `Your dispute has been resolved: ${resolution.trim()}`;
      if (deal?.buyer_id) notify({ userId: deal.buyer_id, title: 'Dispute Resolved', body: msg, type: 'deal_update', data: { dealId: deal.id } }).catch(() => {});
      if (deal?.seller_id) notify({ userId: deal.seller_id, title: 'Dispute Resolved', body: msg, type: 'deal_update', data: { dealId: deal.id } }).catch(() => {});

      return { success: true };
    }
  );
}
