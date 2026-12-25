import { prisma } from '../db/client';
import webpush from 'web-push';

webpush.setVapidDetails(
  process.env.VAPID_EMAIL || 'mailto:hello@landfinder.ng',
  process.env.VAPID_PUBLIC_KEY || '',
  process.env.VAPID_PRIVATE_KEY || ''
);

interface NotifyPayload {
  userId: string;
  title: string;
  body: string;
  type: 'deal_update' | 'new_message' | 'review_received' | 'deal_completed' | 'enquiry_received' | 'saved_search_match';
  data?: Record<string, string>;
}

export async function notify(payload: NotifyPayload): Promise<void> {
  const { userId, title, body, type, data } = payload;

  // Store in-app notification
  await prisma.notifications.create({
    data: { user_id: userId, title, body, type, data: data || {}, is_read: false }
  });

  // Get all push tokens for this user
  const tokens = await prisma.push_tokens.findMany({ where: { user_id: userId } });
  if (!tokens.length) return;

  const pushPayload = JSON.stringify({ title, body, data: data || {}, type });

  await Promise.allSettled(tokens.map(async (tokenRow) => {
    try {
      if (tokenRow.platform === 'web') {
        // Web Push (VAPID)
        const subscription = JSON.parse(tokenRow.token);
        await webpush.sendNotification(subscription, pushPayload);
      } else {
        // Expo Push (mobile)
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            to: tokenRow.token,
            title,
            body,
            data: data || {},
            sound: 'default',
            priority: 'high',
          })
        });
      }
    } catch (err: any) {
      // If web push subscription is expired/invalid, remove it
      if (tokenRow.platform === 'web' && (err.statusCode === 404 || err.statusCode === 410)) {
        await prisma.push_tokens.deleteMany({
          where: { user_id: userId, token: tokenRow.token }
        }).catch(() => {});
      }
    }
  }));
}
