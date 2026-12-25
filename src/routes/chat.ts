import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Server as SocketServer } from 'socket.io';
import { prisma } from '../db/client';
import { requireAuth } from '../middleware/auth';
import { notify } from '../services/NotificationService';

export async function chatRoutes(server: FastifyInstance) {

  // POST /chat/enquire — buyer sends an enquiry on a property (creates room + opening message + notifies agent)
  server.post<{ Body: { propertyId: string; message: string } }>(
    '/enquire',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { propertyId, message } = request.body;
      if (!propertyId || !message?.trim()) return reply.status(400).send({ error: 'propertyId and message are required' });

      const property = await prisma.properties.findUnique({
        where: { id: propertyId },
        select: { id: true, title: true, agent_id: true }
      });
      if (!property) return reply.status(404).send({ error: 'Property not found' });
      if (!property.agent_id) return reply.status(400).send({ error: 'Property has no agent' });
      if (property.agent_id === user.id) return reply.status(400).send({ error: 'Cannot enquire on your own listing' });

      // Get or create direct room
      const existing = await prisma.$queryRaw<any[]>`
        SELECT cr.id FROM chat_rooms cr
        JOIN chat_participants cp1 ON cp1.room_id = cr.id AND cp1.user_id = ${user.id}::uuid
        JOIN chat_participants cp2 ON cp2.room_id = cr.id AND cp2.user_id = ${property.agent_id}::uuid
        WHERE cr.type = 'direct' AND cr.property_id = ${propertyId}::uuid
        LIMIT 1
      `;

      let roomId: string;
      if (existing.length > 0) {
        roomId = existing[0].id;
      } else {
        const room = await prisma.chat_rooms.create({
          data: { type: 'direct', property_id: propertyId, created_by: user.id }
        });
        await prisma.chat_participants.createMany({
          data: [{ room_id: room.id, user_id: user.id }, { room_id: room.id, user_id: property.agent_id }]
        });
        roomId = room.id;
      }

      // Send opening message
      await prisma.messages.create({
        data: { room_id: roomId, sender_id: user.id, body: message.trim() }
      });
      await prisma.chat_rooms.update({ where: { id: roomId }, data: { updated_at: new Date() } });

      // Notify agent
      notify({
        userId: property.agent_id,
        title: `Enquiry: ${property.title}`,
        body: `${user.name}: ${message.trim().slice(0, 80)}`,
        type: 'enquiry_received',
        data: { roomId, propertyId }
      }).catch(() => {});

      return { success: true, roomId };
    }
  );

  // POST /chat/rooms — create or get existing direct chat room
  interface CreateRoomBody {
    recipientId: string;
    propertyId?: string;
    dealId?: string;
  }
  server.post<{ Body: CreateRoomBody }>(
    '/rooms',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { recipientId, propertyId, dealId } = request.body;

      if (!recipientId) return reply.status(400).send({ error: 'recipientId is required' });
      if (recipientId === user.id) return reply.status(400).send({ error: 'Cannot chat with yourself' });

      // Check if direct room already exists between these two users
      const existing = await prisma.$queryRaw<any[]>`
        SELECT cr.id FROM chat_rooms cr
        JOIN chat_participants cp1 ON cp1.room_id = cr.id AND cp1.user_id = ${user.id}::uuid
        JOIN chat_participants cp2 ON cp2.room_id = cr.id AND cp2.user_id = ${recipientId}::uuid
        WHERE cr.type = 'direct'
        LIMIT 1
      `;

      if (existing.length > 0) {
        return { roomId: existing[0].id, isNew: false };
      }

      // Create new room
      const room = await prisma.chat_rooms.create({
        data: {
          type: 'direct',
          property_id: propertyId || null,
          deal_id: dealId || null,
          created_by: user.id
        }
      });

      // Add both participants
      await prisma.chat_participants.createMany({
        data: [
          { room_id: room.id, user_id: user.id },
          { room_id: room.id, user_id: recipientId }
        ]
      });

      return { roomId: room.id, isNew: true };
    }
  );

  // GET /chat/rooms — list all rooms for current user
  server.get('/rooms', { preHandler: requireAuth }, async (request) => {
    const user = (request as any).user;

    const rooms = await prisma.$queryRaw<any[]>`
      SELECT
        cr.id,
        cr.type,
        cr.name,
        cr.property_id,
        cr.deal_id,
        cr.updated_at,
        (
          SELECT json_build_object(
            'id', m.id,
            'body', m.body,
            'sender_id', m.sender_id,
            'created_at', m.created_at
          )
          FROM messages m
          WHERE m.room_id = cr.id
          ORDER BY m.created_at DESC
          LIMIT 1
        ) as last_message,
        (
          SELECT json_agg(json_build_object(
            'user_id', u.id,
            'name', u.name,
            'role', u.role
          ))
          FROM chat_participants cp2
          JOIN users u ON u.id = cp2.user_id
          WHERE cp2.room_id = cr.id AND cp2.user_id != ${user.id}::uuid
        ) as other_participants
      FROM chat_rooms cr
      JOIN chat_participants cp ON cp.room_id = cr.id AND cp.user_id = ${user.id}::uuid
      ORDER BY cr.updated_at DESC
    `;

    return { rooms };
  });

  // GET /chat/rooms/:id/messages — message history
  server.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>(
    '/rooms/:id/messages',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { id } = request.params;
      const limit = Math.min(parseInt(request.query.limit || '50'), 100);

      // Verify user is participant
      const participant = await prisma.chat_participants.findFirst({
        where: { room_id: id, user_id: user.id }
      });
      if (!participant) return reply.status(403).send({ error: 'Not a participant in this room' });

      const messages = await prisma.messages.findMany({
        where: { room_id: id },
        orderBy: { created_at: 'desc' },
        take: limit,
        include: {
          users: { select: { id: true, name: true, role: true } }
        }
      });

      return { messages: messages.reverse() };
    }
  );

  // POST /chat/rooms/:id/messages — send message (REST fallback)
  server.post<{ Params: { id: string }; Body: { body: string } }>(
    '/rooms/:id/messages',
    { preHandler: requireAuth },
    async (request, reply) => {
      const user = (request as any).user;
      const { id } = request.params;
      const { body } = request.body;

      if (!body?.trim()) return reply.status(400).send({ error: 'Message body is required' });

      const participant = await prisma.chat_participants.findFirst({
        where: { room_id: id, user_id: user.id }
      });
      if (!participant) return reply.status(403).send({ error: 'Not a participant in this room' });

      const message = await prisma.messages.create({
        data: { room_id: id, sender_id: user.id, body: body.trim() },
        include: { users: { select: { id: true, name: true, role: true } } }
      });

      // Update room updated_at
      await prisma.chat_rooms.update({
        where: { id },
        data: { updated_at: new Date() }
      });

      return { message };
    }
  );
}

// Socket.io setup — called from index.ts with the http server
export function setupSocketIO(httpServer: any) {
  const io = new SocketServer(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    transports: ['websocket', 'polling']
  });

  // Auth middleware for socket connections
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token;
      if (!token) return next(new Error('Authentication required'));

      const session = await prisma.user_sessions.findFirst({
        where: { session_token: token, is_active: true },
        include: { users: true }
      });

      if (!session || !session.users || new Date() > session.expires_at) {
        return next(new Error('Invalid or expired session'));
      }

      (socket as any).user = session.users;
      next();
    } catch (err) {
      next(new Error('Authentication failed'));
    }
  });

  io.on('connection', (socket) => {
    const user = (socket as any).user;
    console.log(`[SOCKET] User connected: ${user.id}`);

    // Join all user's chat rooms on connect
    socket.on('join_rooms', async () => {
      const participants = await prisma.chat_participants.findMany({
        where: { user_id: user.id },
        select: { room_id: true }
      });
      participants.forEach(p => socket.join(p.room_id));
      console.log(`[SOCKET] User ${user.id} joined ${participants.length} rooms`);
    });

    // Send message via socket
    socket.on('send_message', async (data: { roomId: string; body: string }, callback) => {
      try {
        const { roomId, body } = data;
        if (!body?.trim()) return callback?.({ error: 'Empty message' });

        // Verify participant
        const participant = await prisma.chat_participants.findFirst({
          where: { room_id: roomId, user_id: user.id }
        });
        if (!participant) return callback?.({ error: 'Not a participant' });

        const message = await prisma.messages.create({
          data: { room_id: roomId, sender_id: user.id, body: body.trim() },
          include: { users: { select: { id: true, name: true, role: true } } }
        });

        await prisma.chat_rooms.update({
          where: { id: roomId },
          data: { updated_at: new Date() }
        });

        // Notify other participants (async, non-blocking)
        prisma.chat_participants.findMany({
          where: { room_id: roomId, user_id: { not: user.id } },
          select: { user_id: true }
        }).then(others => {
          others.forEach(p => notify({
            userId: p.user_id,
            title: `New message from ${user.name}`,
            body: body.trim().slice(0, 80),
            type: 'new_message',
            data: { roomId }
          }).catch(() => {}));
        }).catch(() => {});

        // Broadcast to all room participants
        io.to(roomId).emit('new_message', {
          id: message.id,
          roomId,
          body: message.body,
          senderId: message.sender_id,
          senderName: message.users.name,
          senderRole: message.users.role,
          createdAt: message.created_at
        });

        callback?.({ success: true, messageId: message.id });
      } catch (err: any) {
        console.error('[SOCKET] send_message error:', err);
        callback?.({ error: 'Failed to send message' });
      }
    });

    socket.on('disconnect', () => {
      console.log(`[SOCKET] User disconnected: ${user.id}`);
    });
  });

  return io;
}
