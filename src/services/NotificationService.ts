import { prisma } from '../db/client';

interface NotifyPayload {
  userId: string;
  title: string;
  body: string;
  type: 'deal_update' | 'new_message' | 'review_received' | 'deal_completed';
  data?: Record<string, string>;
}

export async function notify(payload: NotifyPayload): Promise<void> {
  const { userId, title, body, type, data } = payload;

  // Store in-app notification
  await prisma.notifications.create({
    data: { user_id: userId, title, body, type, data: data || {}, is_read: false }
  });

  // Send Expo push if token exists
  const tokenRow = await prisma.push_tokens.findFirst({ where: { user_id: userId } });
  if (!tokenRow) return;

  try {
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
  } catch (err) {
    console.error('[NotificationService] Push failed:', err);
  }
}
