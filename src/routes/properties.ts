import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

export async function propertyRoutes(server: FastifyInstance) {

  // GET /properties
  server.get<{ Querystring: { search?: string; type?: string; minPrice?: string; maxPrice?: string; verified?: string; agentId?: string; minBedrooms?: string } }>('/', async (request) => {
    const { search, type, minPrice, maxPrice, verified, agentId, minBedrooms } = request.query;

    const where: any = {};
    if (agentId) where.agent_id = agentId;
    if (type && type !== 'all') where.type = type;
    if (verified === 'true') where.verified_status = 'Verified';
    if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = parseFloat(minPrice);
      if (maxPrice) where.price.lte = parseFloat(maxPrice);
    }
    if (minBedrooms) where.bedrooms = { gte: parseInt(minBedrooms) };
    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { location: { contains: search, mode: 'insensitive' } },
      ];
    }

    return prisma.properties.findMany({
      where,
      orderBy: { created_at: 'desc' },
      include: { users: { select: { id: true, name: true, role: true, verification_status: true, verification_tier: true } } }
    });
  });

  // GET /properties/:id
  server.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const property = await prisma.properties.findUnique({
      where: { id: request.params.id },
      include: { users: { select: { id: true, name: true, role: true, verification_status: true, verification_tier: true } } }
    });
    if (!property) return reply.status(404).send({ error: 'Property not found' });
    // Strip internal CoreID ref before returning
    const { coreid_property_ref: _, ...safeProperty } = property;
    return safeProperty;
  });

  interface CreatePropertyBody { title: string; price: string; type: string; location: string; size?: string; bedrooms?: string; bathrooms?: string; description?: string; images?: string[]; }

  // POST /properties
  server.post<{ Body: CreatePropertyBody }>('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    if (!['Agent', 'Seller', 'Landlord'].includes(user.role)) {
      return reply.status(403).send({ error: 'Only Agents, Sellers and Landlords can list properties' });
    }
    const { title, price, type, location, size, bedrooms, bathrooms, description, images } = request.body;
    if (!title || !price || !location) {
      return reply.status(400).send({ error: 'title, price and location are required' });
    }

    // Check subscription status
    const now = new Date();
    const activeSub = await prisma.subscriptions.findFirst({
      where: { user_id: user.id, status: 'ACTIVE', expires_at: { gt: now } }
    });

    let isStarterListing = false;

    if (!activeSub) {
      // Starter pack: max 2 free listings allowed
      const existingCount = await prisma.properties.count({ where: { agent_id: user.id } });
      if (existingCount >= 2) {
        return reply.status(403).send({
          error: 'starter_limit_reached',
          message: 'Free starter pack allows up to 2 listings. Subscribe to list more properties.'
        });
      }
      isStarterListing = true;
    }

    const property = await prisma.properties.create({
      data: {
        title, price: parseFloat(price), type, location, size,
        bedrooms: parseInt(bedrooms || '0'), bathrooms: parseInt(bathrooms || '0'),
        description, agent_id: user.id,
        verified_status: isStarterListing ? 'Unverified' : 'Pending',
        images: images || []
      }
    });
    return { success: true, property, isStarterListing };
  });

  // POST /properties/:id/save — save a property
  server.post<{ Params: { id: string } }>('/:id/save', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { id } = request.params;
    const property = await prisma.properties.findUnique({ where: { id } });
    if (!property) return reply.status(404).send({ error: 'Property not found' });
    await prisma.saved_properties.upsert({
      where: { user_id_property_id: { user_id: user.id, property_id: id } },
      create: { user_id: user.id, property_id: id },
      update: {},
    });
    return { success: true, saved: true };
  });

  // DELETE /properties/:id/save — unsave a property
  server.delete<{ Params: { id: string } }>('/:id/save', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    await prisma.saved_properties.deleteMany({
      where: { user_id: user.id, property_id: request.params.id }
    });
    return { success: true, saved: false };
  });

  // GET /properties/saved — list saved properties for current user
  server.get('/saved', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const saved = await prisma.saved_properties.findMany({
      where: { user_id: user.id },
      include: {
        properties: {
          include: { users: { select: { id: true, name: true, role: true, verification_tier: true } } }
        }
      },
      orderBy: { created_at: 'desc' }
    });
    return { properties: saved.map(s => s.properties) };
  });
}
