import { FastifyInstance } from 'fastify';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { requireAuth } from '../middleware/auth';
import { randomUUID } from 'crypto';

const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

export async function uploadRoutes(server: FastifyInstance) {
  server.post<{ Body: { contentType: string } }>(
    '/presign',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { contentType } = request.body;
      if (!contentType?.startsWith('image/')) {
        return reply.status(400).send({ error: 'Only image uploads allowed' });
      }
      const ext = contentType.split('/')[1].replace('jpeg', 'jpg');
      const key = `properties/${randomUUID()}.${ext}`;
      const url = await getSignedUrl(
        r2,
        new PutObjectCommand({ Bucket: process.env.R2_BUCKET!, Key: key, ContentType: contentType }),
        { expiresIn: 300 }
      );
      return { url, publicUrl: `${process.env.R2_PUBLIC_URL}/${key}` };
    }
  );
}
