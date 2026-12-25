import { NextResponse } from 'next/server';
import { get } from '@vercel/blob';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';

// Private blob, proxied like progress photos. Only ever serves the requesting
// user's own avatar; the ?v= clients add is for their cache, not a lookup key.
export async function GET() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const avatar = await prisma.avatar.findUnique({ where: { userId } });
  if (!avatar) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const result = await get(avatar.blobPathname, { access: 'private' });
  if (!result || result.statusCode !== 200) {
    return NextResponse.json({ error: 'Photo not found in storage' }, { status: 404 });
  }

  return new NextResponse(result.stream, {
    headers: {
      'Content-Type': result.blob.contentType,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
