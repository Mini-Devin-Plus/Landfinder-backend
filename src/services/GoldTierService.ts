import { prisma } from '../db/client';

const GOLD_DEALS_THRESHOLD = 10;
const GOLD_RATING_THRESHOLD = 4.5;

export async function checkAndUpgradeGold(agentId: string): Promise<boolean> {
  const user = await prisma.users.findUnique({
    where: { id: agentId },
    select: { verification_tier: true, role: true }
  });

  // Only agents with Bronze or Silver tier are eligible
  if (!user || !['Agent'].includes(user.role)) return false;
  if (!user.verification_tier || user.verification_tier === 'None') return false;
  if (user.verification_tier === 'Gold') return false;

  // Count completed deals where this user was the seller/agent
  const completedDeals = await prisma.deals.count({
    where: {
      seller_id: agentId,
      status: 'COMPLETED'
    }
  });

  if (completedDeals < GOLD_DEALS_THRESHOLD) return false;

  // Calculate average rating
  const ratingResult = await prisma.reviews.aggregate({
    where: { agent_id: agentId },
    _avg: { rating: true },
    _count: { rating: true }
  });

  const avgRating = ratingResult._avg.rating ?? 0;
  const reviewCount = ratingResult._count.rating;

  // Need at least 5 reviews to qualify (prevents gaming with 1 review)
  if (reviewCount < 5) return false;
  if (avgRating < GOLD_RATING_THRESHOLD) return false;

  // Upgrade to Gold
  await prisma.users.update({
    where: { id: agentId },
    data: {
      verification_tier: 'Gold',
      updated_at: new Date()
    }
  });

  return true;
}
