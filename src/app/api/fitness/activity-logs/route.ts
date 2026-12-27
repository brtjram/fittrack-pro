import { NextRequest, NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { toDateString } from '@/lib/utils';
import { isCalendarDate, shiftDate, validateActivityInput } from '@fittrack/core';
import {
  deleteActivity,
  importActivities,
  listActivities,
  logActivity,
} from '@/lib/services/activity-log-service';

// Off-plan exercise (a swim instead of a run). POST one activity, or
// { activities: [...] } for an Apple Health import. Rules in
// packages/core off-plan-activity.ts; storage in activity-log-service.ts.

export async function GET(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const url = new URL(request.url);
  const today = toDateString();
  const endDate = isCalendarDate(url.searchParams.get('endDate')) ? url.searchParams.get('endDate')! : today;
  const startDate = isCalendarDate(url.searchParams.get('startDate'))
    ? url.searchParams.get('startDate')!
    : shiftDate(endDate, -27);
  if (startDate > endDate) {
    return NextResponse.json({ error: 'startDate must be before endDate' }, { status: 400 });
  }
  return NextResponse.json(await listActivities(userId, startDate, endDate));
}

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const today = toDateString();

  if (Array.isArray(body.activities)) {
    if (body.activities.length > 200) {
      return NextResponse.json({ error: 'Too many activities at once' }, { status: 400 });
    }
    const valid = [];
    for (const raw of body.activities) {
      const result = validateActivityInput(raw, { today });
      // An import skips what it can't use (a future-dated or malformed
      // workout) rather than failing the whole sync.
      if (result.ok) valid.push(result.value);
    }
    const { created, duplicates } = await importActivities(userId, valid);
    return NextResponse.json({ created, duplicates, skipped: body.activities.length - valid.length });
  }

  const result = validateActivityInput(body, { today });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json(await logActivity(userId, result.value));
}

export async function DELETE(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const id = new URL(request.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'id required' }, { status: 400 });
  }
  const deleted = await deleteActivity(userId, id);
  if (!deleted) {
    return NextResponse.json({ error: 'That activity no longer exists.' }, { status: 404 });
  }
  return NextResponse.json({ success: true });
}
