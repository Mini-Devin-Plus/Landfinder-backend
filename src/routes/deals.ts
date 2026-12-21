import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import { checkAndUpgradeGold } from '../services/GoldTierService';

const VALID_TRANSITIONS: Record<string, string[]> = {
  INITIATED:        ['PENDING_PAYMENT', 'CANCELLED'],
  PENDING_PAYMENT:  ['FUNDED', 'CANCELLED'],
  FUNDED:           ['CONFIRMED', 'CANCELLED'],
  CONFIRMED:        ['COMPLETED', 'DISPUTED'],
  DISPUTED:         ['COMPLETED', 'CANCELLED'],
};

export async function dealRoutes(server: FastifyInstance) {

  // POST /deals/initiate-payment — create Flutterwave payment link for deal funding
  interface InitiatePaymentBody { dealId: string; amount: number; }
  server.post<{ Body: InitiatePaymentBody }>(
    '/initiate-payment',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { dealId, amount } = request.body;

      const deal = await prisma.deals.findUnique({ where: { id: dealId } });
      if (!deal) return reply.status(404).send({ error: 'Deal not found' });
      if (deal.buyer_id !== user.id) return reply.status(403).send({ error: 'Only the buyer can fund this deal' });

      const fwRes = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tx_ref: `deal_${dealId}_${Date.now()}`,
          amount,
          currency: 'NGN',
          redirect_url: `${process.env.APP_URL || 'https://landfinder-web.pages.dev'}/payment-callback`,
          customer: { email: user.email || `${user.phone}@landfinder.ng`, phone_number: user.phone, name: user.name },
          meta: { dealId },
          customizations: { title: 'Landfinder Deal Funding', description: `Fund Protection for ${deal.deal_type} deal` }
        })
      });

      if (!fwRes.ok) return reply.status(502).send({ error: 'Payment initialization failed' });
      const fwData = await fwRes.json() as any;

      // Move deal to PENDING_PAYMENT
      await prisma.deals.update({ where: { id: dealId }, data: { status: 'PENDING_PAYMENT', updated_at: new Date() } });

      return { paymentLink: fwData.data.link, txRef: fwData.data.tx_ref };
    }
  );

  // GET /deals — get all deals for the current user
  server.get('/', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const deals = await prisma.deals.findMany({
      where: {
        OR: [{ buyer_id: user.id }, { seller_id: user.id }]
      },
      include: {
        properties: { select: { id: true, title: true, location: true } },
        users_deals_buyer_idTousers: { select: { id: true, name: true, phone: true } },
        users_deals_seller_idTousers: { select: { id: true, name: true, phone: true } }
      },
      orderBy: { created_at: 'desc' }
    });
    return { deals };
  });

  // GET /deals/:id — get single deal
  server.get<{ Params: { id: string } }>('/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const deal = await prisma.deals.findUnique({
      where: { id: request.params.id },
      include: {
        properties: { select: { id: true, title: true, location: true, price: true } },
        users_deals_buyer_idTousers: { select: { id: true, name: true, phone: true } },
        users_deals_seller_idTousers: { select: { id: true, name: true, phone: true } }
      }
    });
    if (!deal) return reply.status(404).send({ error: 'Deal not found' });
    if (deal.buyer_id !== user.id && deal.seller_id !== user.id) {
      return reply.status(403).send({ error: 'Access denied' });
    }
    return deal;
  });

  // POST /deals — create a new deal
  interface CreateDealBody {
    propertyId: string;
    sellerId: string;
    dealType: 'standard' | 'escrow';
    amount: string;
  }
  server.post<{ Body: CreateDealBody }>('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { propertyId, sellerId, dealType, amount } = request.body;

    if (!propertyId || !sellerId || !dealType || !amount) {
      return reply.status(400).send({ error: 'propertyId, sellerId, dealType and amount are required' });
    }

    const property = await prisma.properties.findUnique({ where: { id: propertyId } });
    if (!property) return reply.status(404).send({ error: 'Property not found' });

    const deal = await prisma.deals.create({
      data: {
        property_id: propertyId,
        buyer_id: user.id,
        seller_id: sellerId,
        deal_type: dealType,
        amount: parseFloat(amount),
        status: 'INITIATED'
      }
    });

    return { success: true, deal };
  });

  // PATCH /deals/:id — update deal status
  interface UpdateDealBody { status: string; }
  server.patch<{ Params: { id: string }; Body: UpdateDealBody }>(
    '/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { status: newStatus } = request.body;

      const deal = await prisma.deals.findUnique({ where: { id: request.params.id } });
      if (!deal) return reply.status(404).send({ error: 'Deal not found' });
      if (deal.buyer_id !== user.id && deal.seller_id !== user.id) {
        return reply.status(403).send({ error: 'Access denied' });
      }

      const currentStatus = deal.status || 'INITIATED';
      const allowed = VALID_TRANSITIONS[currentStatus] || [];
      if (!allowed.includes(newStatus)) {
        return reply.status(400).send({
          error: `Cannot transition from ${currentStatus} to ${newStatus}`,
          allowedTransitions: allowed
        });
      }

      const updated = await prisma.deals.update({
        where: { id: request.params.id },
        data: { status: newStatus, updated_at: new Date() }
      });

      // Gold tier check — runs async after COMPLETED transition, does not block response
      if (newStatus === 'COMPLETED' && deal.seller_id) {
        checkAndUpgradeGold(deal.seller_id).catch((err) => {
          server.log.error(`GoldTierService error for seller ${deal.seller_id}: ${err.message}`);
        });
      }

      return { success: true, deal: updated };
    }
  );
}
