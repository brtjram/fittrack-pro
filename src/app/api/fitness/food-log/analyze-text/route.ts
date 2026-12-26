import { NextRequest, NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { checkAiQuota } from '@/lib/services/ai-usage-service';
import { analyzeFoodDescription } from '@/lib/services/food-photo-service';

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  const { description } = body ?? {};

  if (typeof description !== 'string' || !description.trim()) {
    return NextResponse.json({ error: 'Missing required field: description.' }, { status: 400 });
  }
  if (description.length > 2000) {
    return NextResponse.json({ error: 'Description is too long.' }, { status: 413 });
  }

  // Per-user AI quota (shared photo+text). 429 with a friendly message the
  // app surfaces as-is, instead of a raw status.
  const quota = await checkAiQuota(userId, 'food_ai');
  if (!quota.allowed) {
    return NextResponse.json({ error: quota.message }, { status: 429 });
  }

  try {
    const result = await analyzeFoodDescription(userId, description.trim());
    return NextResponse.json(result);
  } catch (err) {
    // Log server-side: a silent 500 here once hid a model-migration break.
    console.error('[food-log/analyze-text]', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Could not analyze that description.' }, { status: 500 });
  }
}
