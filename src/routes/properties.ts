import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';

export async function propertyRoutes(server: FastifyInstance) {

  // GET /properties
  server.get('/', async () => {
    return prisma.properties.findMany({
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

  interface CreatePropertyBody { title: string; price: string; type: string; location: string; size?: string; bedrooms?: string; bathrooms?: string; description?: string; }

  // POST /properties
  server.post<{ Body: CreatePropertyBody }>('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    if (!['Agent', 'Seller', 'Landlord'].includes(user.role)) {
      return reply.status(403).send({ error: 'Only Agents, Sellers and Landlords can list properties' });
    }
    const { title, price, type, location, size, bedrooms, bathrooms, description } = request.body;
    if (!title || !price || !location) {
      return reply.status(400).send({ error: 'title, price and location are required' });
    }
    const property = await prisma.properties.create({
      data: { title, price: parseFloat(price), type, location, size, bedrooms: parseInt(bedrooms || '0'), bathrooms: parseInt(bathrooms || '0'), description, agent_id: user.id, verified_status: 'Pending', images: [] }
    });
    return { success: true, property };
  });
}
