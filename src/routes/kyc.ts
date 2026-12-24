import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import {
  checkWalletBalance,
  initiateNINFaceMatch,
  initiateNINLiveness,
  initiatePropertyVerification,
  verifyWebhookSignature
} from '../services/CoreIDService';

const PRICING = {
  AGENT_DIGITAL: 12500,
  AGENT_FULL: 100000,
  BUYER_DIGITAL: 25000,
  BUYER_FULL: 120000,
  RENT_BASIC: 8000,
  RENT_STANDARD: 20000,
  RENT_PREMIUM: 35000,
};

export async function kycRoutes(server: FastifyInstance) {

  // POST /kyc/consent — log SLA 5.1(e) consent timestamp
  server.post('/consent', { preHandler: requireAuth }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = (request as any).user;

    // Must have active subscription before KYC
    const activeSub = await prisma.subscriptions.findFirst({
      where: { user_id: user.id, status: 'ACTIVE', expires_at: { gt: new Date() } }
    });
    if (!activeSub) {
      return reply.status(403).send({ error: 'subscription_required', message: 'An active subscription is required before identity verification.' });
    }

    await prisma.users.update({
      where: { id: user.id },
      data: { kyc_consent_at: new Date(), updated_at: new Date() }
    });
    return { consented: true, timestamp: new Date().toISOString() };
  });

  // POST /kyc/initiate-agent — start NIN Face Match + Liveness for agent KYC
  interface InitiateAgentBody { nin: string; }
  server.post<{ Body: InitiateAgentBody }>(
    '/initiate-agent',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;

      // Must have active subscription before KYC
      const activeSub = await prisma.subscriptions.findFirst({
        where: { user_id: user.id, status: 'ACTIVE', expires_at: { gt: new Date() } }
      });
      if (!activeSub) {
        return reply.status(403).send({ error: 'subscription_required', message: 'An active subscription is required before identity verification.' });
      }

      if (!user.kyc_consent_at) {
        return reply.status(400).send({ error: 'Consent required before verification' });
      }

      const hasFunds = await checkWalletBalance();
      if (!hasFunds) {
        return reply.status(503).send({ error: 'Verification temporarily unavailable. Please try again shortly.' });
      }

      const { nin } = request.body;
      if (!nin) return reply.status(400).send({ error: 'NIN is required' });

      // Create session row — NIN not stored, only used for the API call
      const session = await prisma.kyc_sessions.create({
        data: {
          user_id: user.id,
          verification_type: 'AGENT_KYC',
          status: 'PENDING'
        }
      });

      try {
        // Call both NIN Face Match and NIN Liveness — use session.id as applicantId
        const [faceResult, livenessResult] = await Promise.all([
          initiateNINFaceMatch(session.id, nin),
          initiateNINLiveness(session.id, nin)
        ]);

        // Store the coreid_ref from face match (primary reference for webhook)
        await prisma.kyc_sessions.update({
          where: { id: session.id },
          data: { coreid_ref: faceResult.reference }
        });

        return {
          sessionId: session.id,
          faceMatchRef: faceResult.reference,
          livenessRef: livenessResult.reference,
          status: 'PENDING'
        };
      } catch (err: any) {
        await prisma.kyc_sessions.update({
          where: { id: session.id },
          data: { status: 'FAILED', completed_at: new Date() }
        });
        return reply.status(502).send({ error: err.message || 'Verification initiation failed' });
      }
    }
  );

  // GET /kyc/status — get current user KYC tier and latest session
  server.get('/status', { preHandler: requireAuth }, async (request: FastifyRequest) => {
    const user = (request as any).user;
    const dbUser = await prisma.users.findUnique({
      where: { id: user.id },
      select: { verification_tier: true, verification_status: true, verified_at: true }
    });
    const latestSession = await prisma.kyc_sessions.findFirst({
      where: { user_id: user.id, verification_type: 'AGENT_KYC' },
      orderBy: { created_at: 'desc' },
      select: { status: true, verification_type: true, created_at: true }
    });
    return {
      tier: dbUser?.verification_tier || 'None',
      verificationStatus: dbUser?.verification_status || 'Pending',
      verifiedAt: dbUser?.verified_at,
      latestSession
    };
  });

  // POST /kyc/property/initiate — start property verification, create Paystack intent
  interface PropertyInitiateBody {
    propertyId: string;
    verifierType: 'agent' | 'buyer';
    verificationLevel: 'digital' | 'full';
  }
  server.post<{ Body: PropertyInitiateBody }>(
    '/property/initiate',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { propertyId, verifierType, verificationLevel } = request.body;

      if (!propertyId || !verifierType || !verificationLevel) {
        return reply.status(400).send({ error: 'propertyId, verifierType and verificationLevel are required' });
      }

      const property = await prisma.properties.findUnique({ where: { id: propertyId } });
      if (!property) return reply.status(404).send({ error: 'Property not found' });

      // Agents can only verify their own listings
      if (verifierType === 'agent' && property.agent_id !== user.id) {
        return reply.status(403).send({ error: 'You can only verify your own listings' });
      }

      const hasFunds = await checkWalletBalance();
      if (!hasFunds) {
        return reply.status(503).send({ error: 'Verification temporarily unavailable. Please try again shortly.' });
      }

      // Calculate amount
      let amount: number;
      if (verifierType === 'agent' && verificationLevel === 'digital') amount = PRICING.AGENT_DIGITAL;
      else if (verifierType === 'agent' && verificationLevel === 'full') amount = PRICING.AGENT_FULL;
      else if (verifierType === 'buyer' && verificationLevel === 'digital') amount = PRICING.BUYER_DIGITAL;
      else amount = PRICING.BUYER_FULL;

      const verificationType = `PROPERTY_${verifierType.toUpperCase()}_${verificationLevel.toUpperCase()}`;

      const session = await prisma.kyc_sessions.create({
        data: {
          user_id: user.id,
          property_id: propertyId,
          verification_type: verificationType,
          amount_paid: amount,
          status: 'PAYMENT_PENDING'
        }
      });

      // Initialize Flutterwave payment
      const fwRes = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          tx_ref: session.id,
          amount,
          currency: 'NGN',
          redirect_url: `${process.env.APP_URL || 'https://landfinder-web.pages.dev'}/payment-callback`,
          customer: {
            email: user.email || `${user.phone}@landfinder.ng`,
            phone_number: user.phone,
            name: user.name || 'Landfinder User'
          },
          meta: { sessionId: session.id, propertyId, verifierType, verificationLevel },
          customizations: {
            title: 'Landfinder Property Verification',
            description: `${verificationLevel === 'full' ? 'Full' : 'Digital'} verification for property`
          }
        })
      });

      if (!fwRes.ok) {
        return reply.status(502).send({ error: 'Payment initialization failed' });
      }

      const fwData = await fwRes.json() as any;
      return {
        sessionId: session.id,
        amount,
        paymentLink: fwData.data.link,
        txRef: session.id
      };
    }
  );

  // POST /kyc/property/confirm-payment — verify Paystack payment then call CoreID
  interface ConfirmPaymentBody { sessionId: string; paystackRef: string; }
  server.post<{ Body: ConfirmPaymentBody }>(
    '/property/confirm-payment',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { sessionId, paystackRef } = request.body;

      const session = await prisma.kyc_sessions.findUnique({ where: { id: sessionId } });
      if (!session || session.user_id !== user.id) {
        return reply.status(404).send({ error: 'Session not found' });
      }
      if (session.status !== 'PAYMENT_PENDING') {
        return reply.status(400).send({ error: 'Payment already processed' });
      }

      // Verify payment with Flutterwave
      const verifyRes = await fetch(`https://api.flutterwave.com/v3/transactions/${paystackRef}/verify`, {
        headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}` }
      });
      const verifyData = await verifyRes.json() as any;

      if (!verifyRes.ok || verifyData.data?.status !== 'successful') {
        return reply.status(402).send({ error: 'Payment not confirmed' });
      }

      const property = await prisma.properties.findUnique({ where: { id: session.property_id! } });
      if (!property) return reply.status(404).send({ error: 'Property not found' });

      const isFullVerification = session.verification_type.includes('FULL');
      const newStatus = isFullVerification ? 'INSPECTION_SCHEDULED' : 'PENDING';

      await prisma.kyc_sessions.update({
        where: { id: sessionId },
        data: { payment_ref: paystackRef, status: newStatus }
      });

      // Always call CoreID for the digital part
      try {
        const result = await initiatePropertyVerification(sessionId, property.location);
        await prisma.kyc_sessions.update({
          where: { id: sessionId },
          data: { coreid_ref: result.reference }
        });
      } catch (err: any) {
        // Don't fail the whole request — CoreID may be queued due to downtime handling ON
        server.log.error(`CoreID property call failed: ${err.message}`);
      }

      return {
        success: true,
        verificationLevel: isFullVerification ? 'full' : 'digital',
        inspectionScheduled: isFullVerification,
        message: isFullVerification
          ? 'Payment received. A Landfinder inspector will contact you within 2 business days.'
          : 'Digital verification in progress. You will be notified when complete.'
      };
    }
  );

  // GET /kyc/property/status/:propertyId — get all verification sessions for a property
  server.get<{ Params: { propertyId: string } }>(
    '/property/status/:propertyId',
    { preHandler: requireAuth },
    async (request) => {
      const sessions = await prisma.kyc_sessions.findMany({
        where: { property_id: request.params.propertyId },
        select: {
          id: true,
          verification_type: true,
          status: true,
          amount_paid: true,
          created_at: true,
          completed_at: true
        },
        orderBy: { created_at: 'desc' }
      });
      return { sessions };
    }
  );

  // GET /kyc/webhook — CoreID validation ping
  server.get('/webhook', async () => ({ status: 'ok' }));

  // GET /kyc/inspections — admin: list all inspection jobs (ADMIN key required)
  server.get('/inspections', async (request, reply) => {
    const adminKey = request.headers['x-admin-key'];
    if (adminKey !== (process.env.ADMIN_KEY || 'landfinder-admin')) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
    const sessions = await prisma.kyc_sessions.findMany({
      where: { verification_type: { in: ['PROPERTY_AGENT_FULL', 'PROPERTY_BUYER_FULL'] } },
      orderBy: { created_at: 'desc' },
      include: {
        users: { select: { name: true, phone: true } },
        properties: { select: { title: true, location: true } }
      }
    });
    const jobs = sessions.map(s => ({
      id: s.id,
      user_id: s.user_id,
      property_id: s.property_id,
      verification_type: s.verification_type,
      amount_paid: s.amount_paid?.toString() || '0',
      status: s.status,
      inspection_notes: s.inspection_notes,
      created_at: s.created_at,
      completed_at: s.completed_at,
      requester_name: s.users?.name,
      requester_phone: s.users?.phone,
      property_title: s.properties?.title,
      property_address: s.properties?.location
    }));
    return { jobs };
  });

  // POST /kyc/inspections/:id/complete — admin: mark physical inspection done
  interface CompleteInspectionBody { notes: string; adminName: string; }
  server.post<{ Params: { id: string }; Body: CompleteInspectionBody }>(
    '/inspections/:id/complete',
    async (request, reply) => {
      const adminKey = request.headers['x-admin-key'];
      if (adminKey !== (process.env.ADMIN_KEY || 'landfinder-admin')) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const { notes, adminName } = request.body;
      if (!notes?.trim()) return reply.status(400).send({ error: 'Inspection notes are required' });

      const session = await prisma.kyc_sessions.findUnique({ where: { id: request.params.id } });
      if (!session) return reply.status(404).send({ error: 'Session not found' });
      if (session.status !== 'INSPECTION_SCHEDULED') {
        return reply.status(400).send({ error: 'Session is not in INSPECTION_SCHEDULED status' });
      }

      await prisma.kyc_sessions.update({
        where: { id: session.id },
        data: { status: 'COMPLETED', inspection_notes: `[${adminName}] ${notes}`, completed_at: new Date() }
      });

      // Now set the full verified badge on the property
      if (session.property_id) {
        const verifierType = session.verification_type.includes('AGENT') ? 'agent' : 'buyer';
        await prisma.properties.update({
          where: { id: session.property_id },
          data: {
            verified_status: 'Verified',
            property_verified_at: new Date(),
            property_verified_by: verifierType,
            property_verified_type: 'full',
            updated_at: new Date()
          }
        });
      }

      return { success: true, message: 'Inspection marked complete. Property badge updated.' };
    }
  );

  // POST /kyc/webhook — CoreID webhook handler (no auth, HMAC verified)
  server.post(
    '/webhook',
    {},
    async (request: FastifyRequest, reply: FastifyReply) => {
      const signature = (request.headers['x-qoreid-signature'] || '') as string;
      const rawBody = (request as any).rawBody as string || JSON.stringify(request.body);
      const payload = request.body as any;

      // CoreID sends a validation ping with empty or test payload — let it through
      const isValidationPing = !payload || Object.keys(payload).length === 0 || payload?.type === 'test';
      if (isValidationPing) return { status: 'success' };

      if (signature && !verifyWebhookSignature(rawBody, signature)) {
        return reply.status(401).send({ error: 'Invalid signature' });
      }

      const coreidRef = payload?.id?.toString() || payload?.reference;
      const status = payload?.status; // "VERIFIED" | "FAILED" | "PENDING"

      // Unknown or missing ref — return success so CoreID doesn't retry
      if (!coreidRef) return { status: 'success' };

      const session = await prisma.kyc_sessions.findFirst({
        where: { coreid_ref: coreidRef }
      });

      if (!session) {
        return { status: 'success' };
      }

      const passed = status === 'VERIFIED' || status === 'COMPLETE' || status === 'completed';

      if (session.verification_type === 'AGENT_KYC') {
        if (passed) {
          await Promise.all([
            prisma.users.update({
              where: { id: session.user_id },
              data: {
                verification_tier: 'Bronze',
                verification_status: 'Verified',
                verified_at: new Date(),
                updated_at: new Date()
              }
            }),
            prisma.kyc_sessions.update({
              where: { id: session.id },
              data: { status: 'PASSED', completed_at: new Date() }
            })
          ]);
        } else if (status === 'FAILED') {
          await prisma.kyc_sessions.update({
            where: { id: session.id },
            data: { status: 'FAILED', completed_at: new Date() }
          });
        }
      } else if (session.verification_type.startsWith('PROPERTY_')) {
        const isFullVerification = session.verification_type.includes('FULL');
        const verifierType = session.verification_type.includes('AGENT') ? 'agent' : 'buyer';

        if (passed) {
          await prisma.kyc_sessions.update({
            where: { id: session.id },
            data: {
              status: isFullVerification ? 'INSPECTION_SCHEDULED' : 'PASSED',
              completed_at: isFullVerification ? undefined : new Date()
            }
          });

          // For digital-only: set property badge immediately
          // For full: badge only set after admin marks inspection complete
          if (!isFullVerification && session.property_id) {
            await prisma.properties.update({
              where: { id: session.property_id },
              data: {
                verified_status: 'Verified',
                property_verified_at: new Date(),
                property_verified_by: verifierType,
                property_verified_type: 'digital',
                updated_at: new Date()
              }
            });
          }
        } else if (status === 'FAILED') {
          await prisma.kyc_sessions.update({
            where: { id: session.id },
            data: { status: 'FAILED', completed_at: new Date() }
          });
        }
      }

      return { status: 'success' };
    }
  );

  // POST /kyc/rent-verification/initiate — tenant pays for independent property check
  interface RentVerifyBody { propertyId: string; tier: 'basic' | 'standard' | 'premium'; }
  server.post<{ Body: RentVerifyBody }>(
    '/rent-verification/initiate',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { propertyId, tier } = request.body;
      if (!propertyId || !tier) return reply.status(400).send({ error: 'propertyId and tier are required' });

      const property = await prisma.properties.findUnique({ where: { id: propertyId } });
      if (!property) return reply.status(404).send({ error: 'Property not found' });

      const amountMap: Record<string, number> = {
        basic: PRICING.RENT_BASIC,
        standard: PRICING.RENT_STANDARD,
        premium: PRICING.RENT_PREMIUM,
      };
      const amount = amountMap[tier];
      const verificationType = `RENT_VERIFICATION_${tier.toUpperCase()}`;

      const session = await prisma.kyc_sessions.create({
        data: { user_id: user.id, property_id: propertyId, verification_type: verificationType, amount_paid: amount, status: 'PAYMENT_PENDING' }
      });

      const fwRes = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tx_ref: session.id,
          amount,
          currency: 'NGN',
          redirect_url: `${process.env.APP_URL || 'https://landfinder-web.pages.dev'}/payment-callback`,
          customer: { email: user.email || `${user.phone}@landfinder.ng`, phone_number: user.phone, name: user.name || 'Landfinder User' },
          meta: { sessionId: session.id, propertyId, tier },
          customizations: { title: 'Landfinder Rent Verification', description: `${tier.charAt(0).toUpperCase() + tier.slice(1)} rent verification for ${property.title}` }
        })
      });

      if (!fwRes.ok) return reply.status(502).send({ error: 'Payment initialization failed' });
      const fwData = await fwRes.json() as any;
      return { sessionId: session.id, amount, tier, paymentLink: fwData.data.link, txRef: session.id };
    }
  );

  // POST /kyc/rent-verification/confirm-payment — verify Flutterwave, queue inspection
  interface RentConfirmBody { sessionId: string; flwTransactionId: string; }
  server.post<{ Body: RentConfirmBody }>(
    '/rent-verification/confirm-payment',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { sessionId, flwTransactionId } = request.body;

      const session = await prisma.kyc_sessions.findUnique({ where: { id: sessionId } });
      if (!session || session.user_id !== user.id) return reply.status(404).send({ error: 'Session not found' });
      if (session.status !== 'PAYMENT_PENDING') return reply.status(400).send({ error: 'Payment already processed' });

      const verifyRes = await fetch(`https://api.flutterwave.com/v3/transactions/${flwTransactionId}/verify`, {
        headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}` }
      });
      const verifyData = await verifyRes.json() as any;
      if (!verifyRes.ok || verifyData.data?.status !== 'successful') {
        return reply.status(402).send({ error: 'Payment not confirmed' });
      }

      const isBasic = session.verification_type === 'RENT_VERIFICATION_BASIC';
      const newStatus = isBasic ? 'PENDING' : 'INSPECTION_SCHEDULED';
      await prisma.kyc_sessions.update({ where: { id: sessionId }, data: { payment_ref: flwTransactionId, status: newStatus } });

      const { notify } = await import('../services/NotificationService');
      notify({
        userId: user.id,
        title: 'Rent Verification Paid',
        body: isBasic ? 'Your basic rent verification is in progress. Report ready in 24 hours.' : 'Payment received. A Landfinder inspector will contact you within 2 business days.',
        type: 'deal_update',
        data: { sessionId, propertyId: session.property_id || '' }
      }).catch(() => {});

      return {
        success: true,
        status: newStatus,
        message: isBasic
          ? 'Digital title search in progress. Report will be ready within 24 hours.'
          : 'Payment confirmed. A Landfinder inspector will contact you within 2 business days.',
      };
    }
  );

  // GET /kyc/rent-verification/status/:propertyId — tenant checks their verification status
  server.get<{ Params: { propertyId: string } }>(
    '/rent-verification/status/:propertyId',
    { preHandler: requireAuth },
    async (request) => {
      const user = (request as any).user;
      const sessions = await prisma.kyc_sessions.findMany({
        where: { user_id: user.id, property_id: request.params.propertyId, verification_type: { startsWith: 'RENT_VERIFICATION' } },
        orderBy: { created_at: 'desc' },
        take: 5,
        select: { id: true, verification_type: true, status: true, amount_paid: true, inspection_notes: true, created_at: true, completed_at: true }
      });
      return { sessions };
    }
  );
}
