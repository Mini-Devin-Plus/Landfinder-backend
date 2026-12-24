import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

const PLANS: Record<string, { amount: number; durationDays: number; label: string }> = {
  standard: { amount: 9500,  durationDays: 30,  label: 'Agent Standard' },
  pro:      { amount: 22000, durationDays: 30,  label: 'Agent Pro' },
};

export async function subscriptionRoutes(server: FastifyInstance) {

  // GET /subscriptions/status — check if current user has active subscription
  server.get('/status', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const now = new Date();

    const active = await prisma.subscriptions.findFirst({
      where: { user_id: user.id, status: 'ACTIVE', expires_at: { gt: now } },
      orderBy: { expires_at: 'desc' },
      select: { id: true, plan: true, expires_at: true, started_at: true }
    });

    const hasEverSubscribed = !active && !!(await prisma.subscriptions.findFirst({
      where: { user_id: user.id }
    }));

    return {
      isActive: !!active,
      hasEverSubscribed,
      plan: active?.plan || null,
      expiresAt: active?.expires_at || null,
    };
  });

  // POST /subscriptions/initiate — create Flutterwave payment link
  interface InitiateBody { plan: 'standard' | 'pro'; }
  server.post<{ Body: InitiateBody }>('/initiate', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { plan } = request.body;

    if (!PLANS[plan]) return reply.status(400).send({ error: 'Invalid plan. Choose standard or pro.' });
    if (!['Agent', 'Seller', 'Landlord'].includes(user.role)) {
      return reply.status(403).send({ error: 'Only Agents, Sellers and Landlords can subscribe.' });
    }

    const { amount, label } = PLANS[plan];
    const txRef = `sub_${user.id}_${plan}_${Date.now()}`;

    const fwRes = await fetch('https://api.flutterwave.com/v3/payments', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tx_ref: txRef,
        amount,
        currency: 'NGN',
        redirect_url: `https://api.landfinder.ng/subscriptions/callback`,
        customer: { email: user.email || `${user.phone}@landfinder.ng`, phone_number: user.phone, name: user.name },
        meta: { userId: user.id, plan },
        customizations: { title: 'Landfinder Subscription', description: `${label} — Monthly` }
      })
    });

    if (!fwRes.ok) return reply.status(502).send({ error: 'Payment initialization failed' });
    const fwData = await fwRes.json() as any;

    // Store pending subscription row
    await prisma.subscriptions.create({
      data: {
        user_id: user.id,
        plan,
        status: 'PENDING',
        tx_ref: txRef,
        amount,
        started_at: new Date(),
        expires_at: new Date(), // will be updated on callback
      }
    });

    return { paymentLink: fwData.data.link, txRef };
  });

  // GET /subscriptions/callback — Flutterwave redirects here after payment
  server.get<{ Querystring: { tx_ref?: string; transaction_id?: string; status?: string } }>(
    '/callback',
    async (request, reply) => {
      const { tx_ref, transaction_id, status } = request.query;

      if (status !== 'successful' || !tx_ref || !transaction_id) {
        return reply.redirect('landfinder://subscription?status=failed');
      }

      // Verify with Flutterwave
      const verifyRes = await fetch(`https://api.flutterwave.com/v3/transactions/${transaction_id}/verify`, {
        headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}` }
      });
      const verifyData = await verifyRes.json() as any;

      if (verifyData.data?.status !== 'successful') {
        return reply.redirect('landfinder://subscription?status=failed');
      }

      const sub = await prisma.subscriptions.findFirst({ where: { tx_ref } });
      if (!sub) return reply.redirect('landfinder://subscription?status=failed');

      const plan = PLANS[sub.plan];
      const now = new Date();
      const expires = new Date(now.getTime() + plan.durationDays * 24 * 60 * 60 * 1000);

      await prisma.subscriptions.update({
        where: { id: sub.id },
        data: { status: 'ACTIVE', started_at: now, expires_at: expires }
      });

      return reply.redirect(`landfinder://subscription?status=success&plan=${sub.plan}`);
    }
  );
}
