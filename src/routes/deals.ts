import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import { checkAndUpgradeGold } from '../services/GoldTierService';
import { notify } from '../services/NotificationService';
import { calculateFundProtectionFees, calculateStandardFees } from '../services/CommissionService';

const VALID_TRANSITIONS: Record<string, string[]> = {
  INITIATED:        ['PENDING_PAYMENT', 'CANCELLED'],
  PENDING_PAYMENT:  ['FUNDED', 'CANCELLED'],
  FUNDED:           ['CONFIRMED', 'CANCELLED'],
  CONFIRMED:        ['COMPLETED', 'DISPUTED'],
  DISPUTED:         ['COMPLETED', 'CANCELLED'],
};

export async function dealRoutes(server: FastifyInstance) {

  // POST /deals/initiate-payment — create Flutterwave payment link for deal funding
  interface InitiatePaymentBody { dealId: string; }
  server.post<{ Body: InitiatePaymentBody }>(
    '/initiate-payment',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { dealId } = request.body;

      const deal = await prisma.deals.findUnique({ where: { id: dealId } });
      if (!deal) return reply.status(404).send({ error: 'Deal not found' });
      if (deal.buyer_id !== user.id) return reply.status(403).send({ error: 'Only the buyer can fund this deal' });

      const txRef = `deal_${dealId}_${Date.now()}`;
      const propertyAmount = parseFloat(deal.amount.toString());
      const isEscrow = deal.deal_type === 'escrow';

      // Calculate fees
      const fees = isEscrow
        ? calculateFundProtectionFees(propertyAmount)
        : calculateStandardFees(propertyAmount);

      const chargeAmount = isEscrow ? fees.totalBuyerPays : fees.totalBuyerPays;

      // Get seller subaccount for split
      const sellerBank = deal.seller_id
        ? await prisma.seller_bank_accounts.findUnique({ where: { user_id: deal.seller_id } })
        : null;

      // Build split config — Landfinder keeps upfront fee, seller gets remainder on completion
      const subaccounts = sellerBank?.flw_subaccount_id && isEscrow ? [{
        id: sellerBank.flw_subaccount_id,
        transaction_split_ratio: 1,
        transaction_charge_type: 'flat',
        transaction_charge: 0, // seller gets nothing upfront — paid out on COMPLETED
      }] : undefined;

      const fwRes = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tx_ref: txRef,
          amount: chargeAmount,
          currency: 'NGN',
          redirect_url: `https://api.landfinder.ng/deals/payment-redirect?dealId=${dealId}`,
          customer: { email: user.email || `${user.phone}@landfinder.ng`, phone_number: user.phone, name: user.name },
          meta: { dealId, fees: JSON.stringify(fees) },
          customizations: { title: 'Landfinder Deal Funding', description: `Fund Protection for ${deal.deal_type} deal` },
          ...(subaccounts && { subaccounts }),
        })
      });

      if (!fwRes.ok) return reply.status(502).send({ error: 'Payment initialization failed' });
      const fwData = await fwRes.json() as any;

      await prisma.deals.update({
        where: { id: dealId },
        data: { status: 'PENDING_PAYMENT', tx_ref: txRef, updated_at: new Date() }
      });

      return { paymentLink: fwData.data.link, txRef, fees };
    }
  );

  // GET /deals/payment-redirect — Flutterwave redirects here after payment
  // Verifies with FLW, marks deal FUNDED, then redirects to deep link
  server.get<{ Querystring: { dealId?: string; tx_ref?: string; transaction_id?: string; status?: string } }>(
    '/payment-redirect',
    async (request, reply) => {
      const { dealId, tx_ref, transaction_id, status } = request.query;

      if (!dealId || !tx_ref) {
        return reply.redirect('landfinder://deal-status?error=missing_params');
      }

      if (status !== 'successful') {
        return reply.redirect(`landfinder://deal-status?dealId=${dealId}&payment=failed`);
      }

      try {
        // Verify with Flutterwave
        const verifyRes = await fetch(`https://api.flutterwave.com/v3/transactions/${transaction_id}/verify`, {
          headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}` }
        });
        const verifyData = await verifyRes.json() as any;

        if (verifyData.status !== 'success' || verifyData.data?.status !== 'successful') {
          return reply.redirect(`landfinder://deal-status?dealId=${dealId}&payment=failed`);
        }

        const deal = await prisma.deals.findUnique({ where: { id: dealId } });
        if (!deal || deal.tx_ref !== tx_ref) {
          return reply.redirect(`landfinder://deal-status?dealId=${dealId}&payment=failed`);
        }

        if (deal.status === 'PENDING_PAYMENT') {
          await prisma.deals.update({
            where: { id: dealId },
            data: { status: 'FUNDED', updated_at: new Date() }
          });
          const notifData = { dealId, status: 'FUNDED' };
          if (deal.buyer_id) notify({ userId: deal.buyer_id, title: 'Payment Confirmed', body: 'Your funds are now secured. Seller has been notified.', type: 'deal_update', data: notifData }).catch(() => {});
          if (deal.seller_id) notify({ userId: deal.seller_id, title: 'Deal Funded', body: 'Buyer has funded the deal. Please confirm receipt within 25 business days.', type: 'deal_update', data: notifData }).catch(() => {});
        }

        return reply.redirect(`landfinder://deal-status?dealId=${dealId}&payment=success`);
      } catch {
        return reply.redirect(`landfinder://deal-status?dealId=${dealId}&payment=failed`);
      }
    }
  );

  // GET /deals/verify-payment?dealId= — app polls this after returning from browser
  server.get<{ Querystring: { dealId: string } }>(
    '/verify-payment',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { dealId } = request.query;
      const deal = await prisma.deals.findUnique({ where: { id: dealId } });
      if (!deal) return reply.status(404).send({ error: 'Deal not found' });
      if (deal.buyer_id !== user.id && deal.seller_id !== user.id) return reply.status(403).send({ error: 'Access denied' });
      return { status: deal.status };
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

    // Seller must have bank account registered before deal can be created
    const sellerBank = await prisma.seller_bank_accounts.findUnique({ where: { user_id: sellerId } });
    if (!sellerBank) {
      return reply.status(400).send({
        error: 'bank_account_required',
        message: 'The seller has not registered a bank account yet. They must add their bank details before a deal can be created.'
      });
    }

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

    // Auto-create deal chat room between buyer and seller
    const room = await prisma.chat_rooms.create({
      data: { type: 'direct', property_id: propertyId, deal_id: deal.id, created_by: user.id }
    });
    await prisma.chat_participants.createMany({
      data: [{ room_id: room.id, user_id: user.id }, { room_id: room.id, user_id: sellerId }]
    });

    return { success: true, deal, chatRoomId: room.id };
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

      // Gate FUNDED → CONFIRMED: seller must have uploaded docs + buyer must have submitted checklist
      if (currentStatus === 'FUNDED' && newStatus === 'CONFIRMED') {
        const [docCount, checklist] = await Promise.all([
          prisma.deal_documents.count({ where: { deal_id: deal.id } }),
          prisma.deal_checklist.findFirst({ where: { deal_id: deal.id, buyer_id: deal.buyer_id! } })
        ]);
        if (docCount === 0) {
          return reply.status(400).send({ error: 'documents_required', message: 'Seller must upload at least one document before confirming.' });
        }
        if (!checklist || !checklist.documents_reviewed || !checklist.terms_agreed) {
          return reply.status(400).send({ error: 'checklist_required', message: 'Buyer must complete the deal checklist before seller can confirm.' });
        }
      }

      const updated = await prisma.deals.update({
        where: { id: request.params.id },
        data: { status: newStatus, updated_at: new Date() }
      });

      // Notify both parties of status change
      const statusLabels: Record<string, string> = {
        PENDING_PAYMENT: 'Payment required',
        FUNDED: 'Deal funded — confirm receipt',
        CONFIRMED: 'Seller confirmed — complete the deal',
        COMPLETED: 'Deal completed successfully',
        CANCELLED: 'Deal has been cancelled',
      };
      const notifBody = statusLabels[newStatus] || `Deal moved to ${newStatus}`;
      const notifData = { dealId: deal.id, status: newStatus };
      const notifyPromises = [
        deal.buyer_id ? notify({ userId: deal.buyer_id, title: 'Deal Update', body: notifBody, type: 'deal_update', data: notifData }) : Promise.resolve(),
        deal.seller_id ? notify({ userId: deal.seller_id, title: 'Deal Update', body: notifBody, type: 'deal_update', data: notifData }) : Promise.resolve(),
      ];

      // Gold tier check on COMPLETED
      if (newStatus === 'COMPLETED' && deal.seller_id) {
        // Trigger seller payout via Flutterwave transfer
        const sellerBank = await prisma.seller_bank_accounts.findUnique({ where: { user_id: deal.seller_id } });
        if (sellerBank) {
          const propertyAmount = parseFloat(deal.amount.toString());
          const isEscrow = deal.deal_type === 'escrow';
          const fees = isEscrow
            ? calculateFundProtectionFees(propertyAmount)
            : calculateStandardFees(propertyAmount);

          fetch('https://api.flutterwave.com/v3/transfers', {
            method: 'POST',
            headers: { Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              account_bank: sellerBank.bank_code,
              account_number: sellerBank.account_number,
              amount: fees.sellerReceives,
              currency: 'NGN',
              narration: `Landfinder deal payout - ${deal.id}`,
              reference: `payout_${deal.id}_${Date.now()}`,
              meta: [{ FirstName: sellerBank.account_name, Mobile: '', RecipientAddress: '', Sender: 'Landfinder', SenderCountry: 'NG', TransferType: 'PropertyDeal' }]
            })
          }).catch(err => server.log.error(`Payout failed for deal ${deal.id}: ${err.message}`));
        }

        notifyPromises.push(
          checkAndUpgradeGold(deal.seller_id).catch((err) => {
            server.log.error(`GoldTierService error for seller ${deal.seller_id}: ${err.message}`);
          }).then(() => {})
        );
      }

      Promise.all(notifyPromises).catch(() => {});

      return { success: true, deal: updated };
    }
  );

  // GET /deals/:id/documents
  server.get<{ Params: { id: string } }>('/:id/documents', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const deal = await prisma.deals.findUnique({ where: { id: request.params.id } });
    if (!deal) return reply.status(404).send({ error: 'Deal not found' });
    if (deal.buyer_id !== user.id && deal.seller_id !== user.id) return reply.status(403).send({ error: 'Access denied' });
    const docs = await prisma.deal_documents.findMany({
      where: { deal_id: request.params.id },
      orderBy: { created_at: 'asc' },
      include: { users: { select: { name: true } } }
    });
    const checklist = deal.buyer_id ? await prisma.deal_checklist.findFirst({
      where: { deal_id: request.params.id, buyer_id: deal.buyer_id }
    }) : null;
    return { documents: docs, checklist };
  });

  // POST /deals/:id/documents — seller uploads a document URL
  interface AddDocBody { fileUrl: string; documentType: string; label?: string; }
  server.post<{ Params: { id: string }; Body: AddDocBody }>('/:id/documents', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { fileUrl, documentType, label } = request.body;
    if (!fileUrl || !documentType) return reply.status(400).send({ error: 'fileUrl and documentType are required' });
    const deal = await prisma.deals.findUnique({ where: { id: request.params.id } });
    if (!deal) return reply.status(404).send({ error: 'Deal not found' });
    if (deal.seller_id !== user.id) return reply.status(403).send({ error: 'Only the seller can upload documents' });
    if (deal.status !== 'FUNDED') return reply.status(400).send({ error: 'Documents can only be uploaded when deal is FUNDED' });
    const doc = await prisma.deal_documents.create({
      data: { deal_id: deal.id, uploaded_by: user.id, document_type: documentType, file_url: fileUrl, label: label || documentType }
    });
    if (deal.buyer_id) notify({ userId: deal.buyer_id, title: 'Document Uploaded', body: 'The seller has uploaded a document. Please review and complete your checklist.', type: 'deal_update', data: { dealId: deal.id } }).catch(() => {});
    return { success: true, document: doc };
  });

  // POST /deals/:id/checklist — buyer submits checklist
  interface ChecklistBody { documentsReviewed: boolean; inspectionDone: boolean; termsAgreed: boolean; }
  server.post<{ Params: { id: string }; Body: ChecklistBody }>('/:id/checklist', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { documentsReviewed, inspectionDone, termsAgreed } = request.body;
    const deal = await prisma.deals.findUnique({ where: { id: request.params.id } });
    if (!deal) return reply.status(404).send({ error: 'Deal not found' });
    if (deal.buyer_id !== user.id) return reply.status(403).send({ error: 'Only the buyer can submit the checklist' });
    if (deal.status !== 'FUNDED') return reply.status(400).send({ error: 'Checklist can only be submitted when deal is FUNDED' });
    const checklist = await prisma.deal_checklist.upsert({
      where: { deal_id_buyer_id: { deal_id: deal.id, buyer_id: user.id } },
      create: { deal_id: deal.id, buyer_id: user.id, documents_reviewed: documentsReviewed, inspection_done: inspectionDone, terms_agreed: termsAgreed },
      update: { documents_reviewed: documentsReviewed, inspection_done: inspectionDone, terms_agreed: termsAgreed, submitted_at: new Date() }
    });
    if (documentsReviewed && termsAgreed && deal.seller_id) {
      notify({ userId: deal.seller_id, title: 'Buyer Ready', body: 'The buyer has completed their checklist. You can now confirm the deal.', type: 'deal_update', data: { dealId: deal.id } }).catch(() => {});
    }
    return { success: true, checklist };
  });
}
