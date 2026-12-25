import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { authRoutes } from './routes/auth';
import { propertyRoutes } from './routes/properties';
import { userRoutes } from './routes/users';
import { kycRoutes } from './routes/kyc';
import { dealRoutes } from './routes/deals';
import { chatRoutes, setupSocketIO } from './routes/chat';
import { reviewRoutes } from './routes/reviews';
import { notificationRoutes } from './routes/notifications';
import { adminRoutes } from './routes/admin';
import { uploadRoutes } from './routes/upload';
import { subscriptionRoutes } from './routes/subscriptions';
import { bankAccountRoutes } from './routes/bankAccounts';
import { agentDashboardRoutes } from './routes/agentDashboard';
import { disputeRoutes } from './routes/disputes';
import { referralRoutes } from './routes/referrals';
import { savedSearchRoutes, startSavedSearchCron } from './routes/savedSearches';
import { prisma } from './db/client';

const server = Fastify({ logger: true });

// Raw body for webhook HMAC verification
server.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  try {
    (req as any).rawBody = body;
    done(null, JSON.parse(body as string));
  } catch (err: any) {
    done(err, undefined);
  }
});

// Security
server.register(helmet);
server.register(cors, {
  origin: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE']
});
server.register(rateLimit, { max: 100, timeWindow: '1 minute' });

// Routes
server.register(authRoutes, { prefix: '/auth' });
server.register(propertyRoutes, { prefix: '/properties' });
server.register(userRoutes, { prefix: '/users' });
server.register(kycRoutes, { prefix: '/kyc' });
server.register(dealRoutes, { prefix: '/deals' });
server.register(chatRoutes, { prefix: '/chat' });
server.register(reviewRoutes, { prefix: '/reviews' });
server.register(notificationRoutes, { prefix: '/notifications' });
server.register(adminRoutes, { prefix: '/admin' });
server.register(uploadRoutes, { prefix: '/upload' });
server.register(subscriptionRoutes, { prefix: '/subscriptions' });
server.register(bankAccountRoutes, { prefix: '/bank-accounts' });
server.register(agentDashboardRoutes, { prefix: '/agent/dashboard' });
server.register(disputeRoutes, { prefix: '/disputes' });
server.register(referralRoutes, { prefix: '/referrals' });
server.register(savedSearchRoutes, { prefix: '/saved-searches' });

// Health check
server.get('/health', async () => ({
  status: 'ok',
  service: 'landfinder-api',
  timestamp: new Date().toISOString()
}));

const start = async () => {
  try {
    const port = parseInt(process.env.PORT || '3001');
    await server.listen({ port, host: '0.0.0.0' });

    // Attach Socket.io to Fastify's underlying Node http server (same port)
    setupSocketIO(server.server);
    console.log(`Landfinder API + Socket.io running on port ${port}`);

    await prisma.$queryRaw`SELECT 1`;
    console.log('Database connection warmed up');
    startSavedSearchCron();
    console.log('Saved search cron started');
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
};

start();
