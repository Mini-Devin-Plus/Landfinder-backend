import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import crypto from 'crypto';

const OTP_EXPIRY_MINUTES = 10;
const IS_DEV = !process.env.TERMII_API_KEY;

// Returns pinId (Termii) in prod, or a fake pinId in dev
async function sendOTP(phone: string): Promise<{ pinId: string; devOtp?: string } | null> {
  if (IS_DEV) {
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const pinId = `dev_${crypto.randomBytes(8).toString('hex')}`;
    console.log(`\n📱 [DEV OTP] Phone: ${phone} | Code: ${otp} | PinId: ${pinId}\n`);
    // Store otp in pinId for dev verification
    return { pinId: `${pinId}:${otp}`, devOtp: otp };
  }

  try {
    const res = await fetch(`${process.env.TERMII_BASE_URL}/api/sms/otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: process.env.TERMII_API_KEY,
        message_type: 'NUMERIC',
        to: phone,
        from: process.env.TERMII_SENDER_ID || 'LandFinder',
        channel: 'dnd',
        pin_attempts: 3,
        pin_time_to_live: OTP_EXPIRY_MINUTES,
        pin_length: 6,
        pin_placeholder: '< 1234 >',
        message_text: 'Your LandFinder verification code is < 1234 >. Valid for 10 minutes. Do not share.',
        pin_type: 'NUMERIC'
      })
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    return data.pinId ? { pinId: data.pinId } : null;
  } catch {
    return null;
  }
}

async function verifyOTPwithTermii(pinId: string, otp: string): Promise<boolean> {
  if (IS_DEV) {
    // dev pinId format: `dev_<hex>:<otp>`
    const stored = pinId.split(':')[1];
    return stored === otp;
  }

  try {
    const res = await fetch(`${process.env.TERMII_BASE_URL}/api/sms/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: process.env.TERMII_API_KEY, pin_id: pinId, pin: otp })
    });
    if (!res.ok) return false;
    const data: any = await res.json();
    return data.verified === true || data.msisdn !== undefined;
  } catch {
    return false;
  }
}

export async function authRoutes(server: FastifyInstance) {

  // POST /auth/send-otp — rate limited: 3 requests per phone per 15 minutes
  server.post<{ Body: { phone: string } }>('/send-otp', {
    config: { rateLimit: { max: 3, timeWindow: '15 minutes', keyGenerator: (req: any) => req.body?.phone || req.ip } }
  }, async (request, reply) => {
    const { phone } = request.body;
    if (!phone) return reply.status(400).send({ error: 'Phone number required' });

    const result = await sendOTP(phone);
    if (!result) return reply.status(500).send({ error: 'Failed to send OTP' });

    const sessionId = `otp_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    await prisma.otp_sessions.create({
      data: { id: sessionId, phone_number: phone, otp_hash: result.pinId, expires_at: expiresAt, attempts: 0, is_verified: false }
    });

    return { success: true, sessionId };
  });

  // POST /auth/verify-otp
  server.post<{ Body: { sessionId: string; otp: string; userData?: any } }>('/verify-otp', async (request, reply) => {
    const { sessionId, otp, userData } = request.body;
    if (!sessionId || !otp) return reply.status(400).send({ error: 'sessionId and otp required' });

    const session = await prisma.otp_sessions.findUnique({ where: { id: sessionId } });
    if (!session) return reply.status(400).send({ error: 'Invalid session' });
    if (session.is_verified) return reply.status(400).send({ error: 'OTP already used' });
    if (new Date() > session.expires_at) return reply.status(400).send({ error: 'OTP expired' });
    if ((session.attempts ?? 0) >= 3) return reply.status(400).send({ error: 'Too many attempts' });

    await prisma.otp_sessions.update({ where: { id: sessionId }, data: { attempts: { increment: 1 } } });

    const verified = await verifyOTPwithTermii(session.otp_hash, otp);
    if (!verified) return reply.status(400).send({ error: 'Invalid OTP' });

    await prisma.otp_sessions.update({ where: { id: sessionId }, data: { is_verified: true } });

    let user = await prisma.users.findUnique({ where: { phone: session.phone_number } });

    if (!user) {
      if (!userData?.name || !userData?.role) {
        return reply.status(400).send({ error: 'New user — name and role required', isNewUser: true });
      }
      user = await prisma.users.create({
        data: {
          phone: session.phone_number,
          name: userData.name,
          email: userData.email || null,
          role: userData.role,
          phone_verified: true,
          verification_status: 'Pending'
        }
      });
    } else {
      await prisma.users.update({ where: { id: user.id }, data: { phone_verified: true, updated_at: new Date() } });
    }

    const sessionToken = crypto.randomBytes(32).toString('hex');
    await prisma.user_sessions.create({
      data: {
        session_token: sessionToken,
        user_id: user.id,
        is_active: true,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000)
      }
    });

    return { success: true, sessionToken, user: { id: user.id, name: user.name, phone: user.phone, role: user.role, email: user.email } };
  });

  // POST /auth/logout
  server.post('/logout', async (request, reply) => {
    const token = request.headers.authorization?.replace('Bearer ', '');
    if (token) {
      await prisma.user_sessions.updateMany({ where: { session_token: token }, data: { is_active: false } });
    }
    return { success: true };
  });
}
