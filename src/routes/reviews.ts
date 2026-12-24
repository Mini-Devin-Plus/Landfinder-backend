import { FastifyInstance } from 'fastify';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import { notify } from '../services/NotificationService';

export async function reviewRoutes(server: FastifyInstance) {

  // POST /reviews — submit a review after a COMPLETED deal
  interface CreateReviewBody { dealId: string; agentId: string; rating: number; comment?: string; }
  server.post<{ Body: CreateReviewBody }>('/', { preHandler: requireAuth }, async (request, reply) => {
    const user = (request as any).user;
    const { dealId, agentId, rating, comment } = request.body;

    if (!dealId || !agentId || !rating) {
      return reply.status(400).send({ error: 'dealId, agentId and rating are required' });
    }
    if (rating < 1 || rating > 5) {
      return reply.status(400).send({ error: 'Rating must be between 1 and 5' });
    }

    // Verify deal exists, is COMPLETED, and reviewer was the buyer
    const deal = await prisma.deals.findUnique({ where: { id: dealId } });
    if (!deal) return reply.status(404).send({ error: 'Deal not found' });
    if (deal.status !== 'COMPLETED') return reply.status(400).send({ error: 'Can only review after a completed deal' });
    if (deal.buyer_id !== user.id) return reply.status(403).send({ error: 'Only the buyer can leave a review' });
    if (deal.seller_id !== agentId) return reply.status(400).send({ error: 'Agent does not match this deal' });

    // One review per (reviewer_id, agent_id) pair — MVP constraint
    const dupCheck = await prisma.reviews.findFirst({
      where: { reviewer_id: user.id, agent_id: agentId }
    });
    if (dupCheck) return reply.status(409).send({ error: 'You have already reviewed this agent' });

    const review = await prisma.reviews.create({
      data: {
        agent_id: agentId,
        reviewer_id: user.id,
        rating,
        comment: comment || null,
      }
    });

    // Notify the agent
    notify({
      userId: agentId,
      title: 'New Review',
      body: `You received a ${rating}-star review${comment ? ': ' + comment.slice(0, 60) : ''}`,
      type: 'review_received',
      data: { reviewId: review.id }
    }).catch(() => {});

    return { success: true, review };
  });

  // GET /reviews/agent/:agentId — get all reviews for an agent with summary
  server.get<{ Params: { agentId: string } }>('/agent/:agentId', async (request, reply) => {
    const { agentId } = request.params;

    const reviews = await prisma.reviews.findMany({
      where: { agent_id: agentId },
      include: {
        users_reviews_reviewer_idTousers: { select: { name: true } }
      },
      orderBy: { created_at: 'desc' },
      take: 50,
    });

    const avgRating = reviews.length
      ? reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length
      : 0;

    return {
      reviews: reviews.map(r => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        reviewerName: r.users_reviews_reviewer_idTousers?.name || 'Anonymous',
        createdAt: r.created_at,
      })),
      summary: {
        averageRating: Math.round(avgRating * 10) / 10,
        totalReviews: reviews.length,
      }
    };
  });
}
