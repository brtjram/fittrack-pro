import { NextResponse } from 'next/server';
import { get } from '@vercel/blob';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { isFeedbackAdmin } from '@/lib/services/feedback-service';

// Private feedback screenshot, proxied like avatars/progress photos.
// Admin only: a screenshot can show anything the tester was looking at.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;
  if (!(await isFeedbackAdmin(userId))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { id } = await params;
  const row = await prisma.feedback.findUnique({ where: { id }, select: { screenshotPath: true } });
  if (!row?.screenshotPath) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const result = await get(row.screenshotPath, { access: 'private' });
  if (!result || result.statusCode !== 200) {
    return NextResponse.json({ error: 'Screenshot not found in storage' }, { status: 404 });
  }

  return new NextResponse(result.stream, {
    headers: {
      'Content-Type': result.blob.contentType,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
