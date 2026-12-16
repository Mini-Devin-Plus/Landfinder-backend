import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import crypto from 'crypto';

const OTP_EXPIRY_MINUTES = 5;

function generateOTP(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function hashOTP(otp: string, phone: string): string {
  return crypto.createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY || 'landfinder_secret')
    .update(`${otp}:${phone}`)
    .digest('hex')
    .substring(0, 16);
}

async function sendOTPviaSMS(phone: string, otp: string): Promise<boolean> {
  const apiKey = process.env.TERMII_API_KEY;
  if (!apiKey) {
    console.log(`\n📱 [DEV OTP] Phone: ${phone} | Code: ${otp}\n`);
    return true;
  }
  try {
    const response = await fetch('https://v3.api.termii.com/api/sms/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: phone,
        from: process.env.TERMII_SENDER_ID || 'Landfinder',
        sms: `Your Landfinder OTP is: ${otp}. Valid for ${OTP_EXPIRY_MINUTES} minutes. Do not share this code.`,
        type: 'plain',
        channel: 'dnd',
        api_key: apiKey
      })
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function authRoutes(server: FastifyInstance) {

  // POST /auth/send-otp
  server.post<{ Body: { phone: string } }>('/send-otp', async (request, reply) => {
    const { phone } = request.body;
    if (!phone) return reply.status(400).send({ error: 'Phone number required' });

    const otp = generateOTP();
    const hash = hashOTP(otp, phone);
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
    const sessionId = `otp_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

    await prisma.otp_sessions.create({
      data: { id: sessionId, phone_number: phone, otp_hash: hash, expires_at: expiresAt, attempts: 0, is_verified: false }
    });

    const sent = await sendOTPviaSMS(phone, otp);
    if (!sent) return reply.status(500).send({ error: 'Failed to send OTP' });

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
    if ((session.attempts ?? 0) >= 5) return reply.status(400).send({ error: 'Too many attempts' });

    await prisma.otp_sessions.update({ where: { id: sessionId }, data: { attempts: { increment: 1 } } });

    const expectedHash = hashOTP(otp, session.phone_number);
    if (expectedHash !== session.otp_hash) {
      return reply.status(400).send({ error: 'Invalid OTP' });
    }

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
