import { NextRequest, NextResponse } from 'next/server';
import { put, del } from '@vercel/blob';
import { ANALYTICS_OPT_OUT_HEADER, validateFeedbackInput } from '@fittrack/core';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { checkFeedbackQuota, isFeedbackAdmin } from '@/lib/services/feedback-service';
import { captureServerEvent } from '@/lib/services/analytics-server';

// Tester feedback (queue item 30). POST: any signed-in user, rate-limited.
// GET: admin only (FEEDBACK_ADMIN_EMAILS), newest first. The screenshot is a
// private blob served through ./[id]/screenshot, never a public URL.

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  const validated = validateFeedbackInput(body);
  if (!validated.ok) {
    return NextResponse.json({ error: validated.error }, { status: validated.status });
  }
  const input = validated.value;

  const quota = await checkFeedbackQuota(userId);
  if (!quota.allowed) {
    return NextResponse.json({ error: quota.message }, { status: 429 });
  }

  let screenshotPath: string | null = null;
  try {
    if (input.screenshot) {
      const buffer = Buffer.from(input.screenshot.image, 'base64');
      if (buffer.length === 0) {
        return NextResponse.json({ error: 'Screenshot is empty.' }, { status: 400 });
      }
      const ext = input.screenshot.mediaType === 'image/png' ? 'png' : 'jpg';
      const blob = await put(`feedback/${userId}/${crypto.randomUUID()}.${ext}`, buffer, {
        access: 'private',
        contentType: input.screenshot.mediaType,
      });
      screenshotPath = blob.pathname;
    }

    const row = await prisma.feedback.create({
      data: {
        userId,
        category: input.category,
        message: input.message,
        source: input.source,
        screen: input.screen ?? null,
        platform: input.platform ?? null,
        appVersion: input.appVersion ?? null,
        buildNumber: input.buildNumber ?? null,
        screenshotPath,
      },
      select: { id: true, createdAt: true },
    });

    // Category/source only, and only after the save, so failures never count.
    if (request.headers.get(ANALYTICS_OPT_OUT_HEADER) !== '1') {
      void captureServerEvent(userId, 'feedback_submitted', {
        category: input.category,
        source: input.source,
        has_screenshot: !!screenshotPath,
      });
    }
    return NextResponse.json({ id: row.id, createdAt: row.createdAt }, { status: 201 });
  } catch (err) {
    console.error('[feedback] save failed:', err);
    if (screenshotPath) {
      try { await del(screenshotPath); } catch { /* orphan cleanup is best-effort */ }
    }
    return NextResponse.json(
      { error: 'Could not send feedback. Please try again.' },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;
  if (!(await isFeedbackAdmin(userId))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const rawLimit = Number(new URL(request.url).searchParams.get('limit'));
  const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
  const rows = await prisma.feedback.findMany({
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: { user: { select: { id: true, email: true, name: true } } },
  });
  return NextResponse.json({
    feedback: rows.map((r: any) => ({
      id: r.id,
      category: r.category,
      message: r.message,
      source: r.source,
      screen: r.screen,
      platform: r.platform,
      appVersion: r.appVersion,
      buildNumber: r.buildNumber,
      createdAt: r.createdAt,
      user: r.user,
      screenshotUrl: r.screenshotPath ? `/api/feedback/${r.id}/screenshot` : null,
    })),
  });
}
