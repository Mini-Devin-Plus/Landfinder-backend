import 'dotenv/config';
import Fastify from 'fastify';
import { createServer } from 'http';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { authRoutes } from './routes/auth';
import { propertyRoutes } from './routes/properties';
import { userRoutes } from './routes/users';
import { kycRoutes } from './routes/kyc';
import { dealRoutes } from './routes/deals';
import { chatRoutes, setupSocketIO } from './routes/chat';
import { prisma } from './db/client';

const server = Fastify({ logger: true });
const httpServer = createServer(server.server);
const io = setupSocketIO(httpServer);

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
  origin: process.env.NODE_ENV === 'production' ? true : [
    process.env.APP_URL || 'http://localhost:19006',
    process.env.ADMIN_URL || 'http://localhost:3000'
  ],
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
    // Start http server (wraps Fastify for Socket.io)
    httpServer.listen(port + 1, '0.0.0.0', () => {
      console.log(`Socket.io server running on port ${port + 1}`);
    });
    console.log(`Landfinder API running on port ${port}`);
    await prisma.$queryRaw`SELECT 1`;
    console.log('Database connection warmed up');
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
};

start();
