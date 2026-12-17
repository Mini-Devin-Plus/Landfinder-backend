import crypto from 'crypto';

const BASE_URL = process.env.COREID_BASE_URL || 'https://api.qoreid.com';
const CLIENT_ID = process.env.COREID_CLIENT_ID!;
const SECRET_KEY = process.env.COREID_SECRET_KEY!;
const WEBHOOK_SECRET = process.env.COREID_WEBHOOK_SECRET!;

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;

  const res = await fetch(`${BASE_URL}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: CLIENT_ID, secret: SECRET_KEY })
  });

  if (!res.ok) throw new Error(`CoreID auth failed: ${res.status}`);
  const data = await res.json() as { accessToken: string; expiresIn: number };

  cachedToken = {
    token: data.accessToken,
    expiresAt: Date.now() + (data.expiresIn - 60) * 1000
  };
  return cachedToken.token;
}

export async function checkWalletBalance(): Promise<boolean> {
  try {
    const token = await getAccessToken();
    const res = await fetch(`${BASE_URL}/v1/accounts/wallet`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) return false;
    const data = await res.json() as { balance: number };
    return data.balance >= 5000;
  } catch {
    return false;
  }
}

export async function initiateNINFaceMatch(
  applicantId: string,
  nin: string
): Promise<{ reference: string; status: string }> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE_URL}/v1/ng/identities/nin-face/${applicantId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nin })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as any;
    throw new Error(err.message || `CoreID NIN face match failed: ${res.status}`);
  }
  const data = await res.json() as any;
  return { reference: data.id?.toString() || applicantId, status: data.status || 'PENDING' };
}

export async function initiateNINLiveness(
  applicantId: string,
  nin: string
): Promise<{ reference: string; status: string }> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE_URL}/v1/ng/identities/nin-liveness/${applicantId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nin })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as any;
    throw new Error(err.message || `CoreID NIN liveness failed: ${res.status}`);
  }
  const data = await res.json() as any;
  return { reference: data.id?.toString() || applicantId, status: data.status || 'PENDING' };
}

export async function initiatePropertyVerification(
  applicantId: string,
  address: string
): Promise<{ reference: string; status: string }> {
  const token = await getAccessToken();
  const res = await fetch(`${BASE_URL}/v1/ng/properties/${applicantId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ address })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as any;
    throw new Error(err.message || `CoreID property verification failed: ${res.status}`);
  }
  const data = await res.json() as any;
  return { reference: data.id?.toString() || applicantId, status: data.status || 'PENDING' };
}

export function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  const expected = crypto
    .createHmac('sha512', WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}
