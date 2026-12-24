import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

const FLW_BASE = 'https://api.flutterwave.com/v3';
const flwHeaders = () => ({
  Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
  'Content-Type': 'application/json',
});

export async function bankAccountRoutes(server: FastifyInstance) {

  // GET /bank-accounts/check/:userId — check if a specific user has a bank account (for buyer pre-check)
  server.get<{ Params: { userId: string } }>('/check/:userId', { preHandler: requireAuth }, async (request) => {
    const account = await prisma.seller_bank_accounts.findUnique({
      where: { user_id: request.params.userId },
      select: { is_verified: true, bank_name: true }
    });
    return { hasAccount: !!account, bankName: account?.bank_name || null };
  });

  // GET /bank-accounts/me — get current user's saved bank account
  server.get('/me', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const account = await prisma.seller_bank_accounts.findUnique({ where: { user_id: user.id } });
    return { account };
  });

  // GET /bank-accounts/banks — list Nigerian banks from Flutterwave
  server.get('/banks', async (_request, reply) => {
    const res = await fetch(`${FLW_BASE}/banks/NG`, { headers: flwHeaders() });
    if (!res.ok) return reply.status(502).send({ error: 'Failed to fetch banks' });
    const data = await res.json() as any;
    return { banks: data.data };
  });

  // POST /bank-accounts/resolve — verify account number, return account name
  interface ResolveBody { accountNumber: string; bankCode: string; }
  server.post<{ Body: ResolveBody }>('/resolve', { preHandler: requireAuth }, async (request, reply) => {
    const { accountNumber, bankCode } = request.body;
    if (!accountNumber || !bankCode) return reply.status(400).send({ error: 'accountNumber and bankCode are required' });

    const res = await fetch(`${FLW_BASE}/accounts/resolve`, {
      method: 'POST',
      headers: flwHeaders(),
      body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode }),
    });
    const data = await res.json() as any;
    if (!res.ok || data.status !== 'success') {
      return reply.status(400).send({ error: 'Could not verify account. Check account number and bank.' });
    }
    return { accountName: data.data.account_name, accountNumber: data.data.account_number };
  });

  // POST /bank-accounts — save bank account + create Flutterwave subaccount
  interface SaveBankBody { accountNumber: string; bankCode: string; bankName: string; accountName: string; }
  server.post<{ Body: SaveBankBody }>('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { accountNumber, bankCode, bankName, accountName } = request.body;

    if (!accountNumber || !bankCode || !bankName || !accountName) {
      return reply.status(400).send({ error: 'All bank account fields are required' });
    }

    // Create Flutterwave subaccount for this seller
    const fwRes = await fetch(`${FLW_BASE}/subaccounts`, {
      method: 'POST',
      headers: flwHeaders(),
      body: JSON.stringify({
        account_bank: bankCode,
        account_number: accountNumber,
        business_name: user.name,
        business_email: user.email || `${user.phone}@landfinder.ng`,
        business_mobile: user.phone,
        country: 'NG',
        split_type: 'percentage',
        split_value: 0, // overridden per transaction
      }),
    });

    let flwSubaccountId: string | null = null;
    if (fwRes.ok) {
      const fwData = await fwRes.json() as any;
      flwSubaccountId = fwData.data?.subaccount_id || null;
    } else {
      server.log.warn(`FLW subaccount creation failed for user ${user.id}`);
    }

    const account = await prisma.seller_bank_accounts.upsert({
      where: { user_id: user.id },
      create: {
        user_id: user.id,
        bank_code: bankCode,
        bank_name: bankName,
        account_number: accountNumber,
        account_name: accountName,
        flw_subaccount_id: flwSubaccountId,
        is_verified: true,
      },
      update: {
        bank_code: bankCode,
        bank_name: bankName,
        account_number: accountNumber,
        account_name: accountName,
        flw_subaccount_id: flwSubaccountId,
        is_verified: true,
        updated_at: new Date(),
      },
    });

    return { success: true, account };
  });
}
