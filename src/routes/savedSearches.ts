import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import { notify } from '../services/NotificationService';

interface SaveSearchBody {
  label?: string;
  searchText?: string;
  type?: string;
  minPrice?: string;
  maxPrice?: string;
  minBedrooms?: string;
}

export async function savedSearchRoutes(server: FastifyInstance) {

  // GET /saved-searches
  server.get('/', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;
    const searches = await prisma.saved_searches.findMany({
      where: { user_id: user.id },
      orderBy: { created_at: 'desc' },
    });
    return { searches };
  });

  // POST /saved-searches
  server.post<{ Body: SaveSearchBody }>('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { label, searchText, type, minPrice, maxPrice, minBedrooms } = request.body;

    if (!searchText && !type && !minPrice && !maxPrice && !minBedrooms) {
      return reply.status(400).send({ error: 'At least one filter is required' });
    }

    const count = await prisma.saved_searches.count({ where: { user_id: user.id } });
    if (count >= 10) return reply.status(400).send({ error: 'Maximum 10 saved searches allowed' });

    const search = await prisma.saved_searches.create({
      data: {
        user_id: user.id,
        label: label || buildLabel({ searchText, type, minPrice, maxPrice, minBedrooms }),
        search_text: searchText || null,
        type: type || null,
        min_price: minPrice ? parseFloat(minPrice) : null,
        max_price: maxPrice ? parseFloat(maxPrice) : null,
        min_bedrooms: minBedrooms ? parseInt(minBedrooms) : null,
      }
    });
    return { success: true, search };
  });

  // DELETE /saved-searches/:id
  server.delete<{ Params: { id: string } }>('/:id', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const search = await prisma.saved_searches.findUnique({ where: { id: request.params.id } });
    if (!search || search.user_id !== user.id) return reply.status(404).send({ error: 'Not found' });
    await prisma.saved_searches.delete({ where: { id: request.params.id } });
    return { success: true };
  });
}

function buildLabel({ searchText, type, minPrice, maxPrice, minBedrooms }: Partial<SaveSearchBody>): string {
  const parts: string[] = [];
  if (searchText) parts.push(searchText);
  if (type && type !== 'all') parts.push(type === 'rent' ? 'For Rent' : 'For Sale');
  if (minBedrooms) parts.push(`${minBedrooms}+ beds`);
  if (minPrice && maxPrice) parts.push(`₦${(parseFloat(minPrice)/1000000).toFixed(0)}M–₦${(parseFloat(maxPrice)/1000000).toFixed(0)}M`);
  else if (minPrice) parts.push(`> ₦${(parseFloat(minPrice)/1000000).toFixed(0)}M`);
  else if (maxPrice) parts.push(`< ₦${(parseFloat(maxPrice)/1000000).toFixed(0)}M`);
  return parts.join(' · ') || 'Saved Search';
}

// Cron: run every hour, match new listings against saved searches
export function startSavedSearchCron() {
  const run = async () => {
    try {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      // Get properties created in the last hour
      const newListings = await prisma.properties.findMany({
        where: { created_at: { gte: oneHourAgo } },
        select: { id: true, title: true, location: true, type: true, price: true, bedrooms: true }
      });
      if (!newListings.length) return;

      const searches = await prisma.saved_searches.findMany({
        select: { id: true, user_id: true, label: true, search_text: true, type: true, min_price: true, max_price: true, min_bedrooms: true }
      });

      for (const search of searches) {
        const matches = newListings.filter(p => {
          if (search.type && search.type !== 'all' && p.type !== search.type) return false;
          if (search.min_price && parseFloat(p.price.toString()) < parseFloat(search.min_price.toString())) return false;
          if (search.max_price && parseFloat(p.price.toString()) > parseFloat(search.max_price.toString())) return false;
          if (search.min_bedrooms && (p.bedrooms ?? 0) < search.min_bedrooms) return false;
          if (search.search_text) {
            const q = search.search_text.toLowerCase();
            if (!p.title.toLowerCase().includes(q) && !p.location.toLowerCase().includes(q)) return false;
          }
          return true;
        });

        if (matches.length > 0) {
          const first = matches[0];
          await notify({
            userId: search.user_id,
            title: `New match: ${search.label}`,
            body: `${matches.length} new listing${matches.length > 1 ? 's' : ''} match your saved search — "${first.title}"`,
            type: 'saved_search_match',
            data: { propertyId: first.id, savedSearchId: search.id }
          }).catch(() => {});

          await prisma.saved_searches.update({
            where: { id: search.id },
            data: { last_notified_at: new Date() }
          });
        }
      }
    } catch (err: any) {
      console.error('[SavedSearchCron]', err.message);
    }
  };

  // Run immediately on startup, then every hour
  run();
  setInterval(run, 60 * 60 * 1000);
}
