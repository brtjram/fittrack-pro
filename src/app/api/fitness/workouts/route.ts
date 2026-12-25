import { NextRequest, NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { getWeekNumber, parseDateOnly, toDateString } from '@/lib/utils';
import { RESCHEDULE_ERRORS, isCalendarDate, planReschedule, shiftDate } from '@fittrack/core';

export async function GET(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const url = new URL(request.url);
  const limit = parseInt(url.searchParams.get('limit') || '20');
  const sessionId = url.searchParams.get('sessionId');
  const startDate = url.searchParams.get('startDate');
  const endDate = url.searchParams.get('endDate');

  if (sessionId) {
    const session = await prisma.workoutSession.findFirst({
      where: { userId, sessionId },
    });
    return NextResponse.json(session);
  }

  const where: Record<string, unknown> = { userId };
  if (startDate && endDate) {
    where.date = { gte: startDate, lte: endDate };
  }

  const sessions = await prisma.workoutSession.findMany({
    where,
    orderBy: { date: 'desc' },
    take: limit,
  });

  return NextResponse.json(sessions);
}

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json();
  const { sessionId, date, name, splitDay, exercises, duration, completed, weekNumber, isDeload, notes, rating, cardioLog } = body;

  const existing = await prisma.workoutSession.findFirst({
    where: { userId, sessionId },
  });

  if (existing) {
    const updated = await prisma.workoutSession.update({
      where: { id: existing.id },
      data: {
        exercises: JSON.stringify(exercises),
        duration, completed, notes,
        ...(rating !== undefined && { rating }),
        ...(cardioLog !== undefined && { cardioLog }),
      },
    });
    return NextResponse.json(updated);
  }

  const created = await prisma.workoutSession.create({
    data: {
      userId, sessionId, date, name, splitDay,
      exercises: JSON.stringify(exercises),
      duration, completed: completed ?? false,
      weekNumber: weekNumber ?? 1,
      isDeload: isDeload ?? false,
      notes,
      rating,
      cardioLog,
    },
  });
  return NextResponse.json(created);
}

/**
 * Moves an incomplete session to another day: { sessionId, date, today }. The
 * rules, including what happens if that day is taken, are in planReschedule().
 * Returns { mode, moves } so the app can update what it shows.
 */
export async function PATCH(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  const sessionId = body?.sessionId;
  const date = body?.date;
  if (typeof sessionId !== 'string' || !sessionId) {
    return NextResponse.json({ error: 'sessionId required' }, { status: 400 });
  }
  if (!isCalendarDate(date)) {
    return NextResponse.json({ error: RESCHEDULE_ERRORS.invalid_date }, { status: 400 });
  }
  // The user's date can be a day either side of the server's, never more.
  const serverToday = toDateString();
  const today = isCalendarDate(body.today) && body.today >= shiftDate(serverToday, -1) && body.today <= shiftDate(serverToday, 1)
    ? body.today
    : serverToday;

  const sessions = await prisma.workoutSession.findMany({
    // Up to the day after, so a date stored with a time on the end still matches.
    where: { userId, OR: [{ sessionId }, { date: { gte: date, lt: shiftDate(date, 1) } }] },
    orderBy: { createdAt: 'asc' },
  });
  const plan = planReschedule({ sessions, sessionId, to: date, today });
  if (!plan.ok) {
    const status = { not_found: 404, completed: 409, invalid_date: 400, past_date: 400, too_far: 400 }[plan.reason];
    return NextResponse.json({ error: RESCHEDULE_ERRORS[plan.reason] }, { status });
  }

  try {
    // Both halves of a swap or neither. A session that was finished, moved or
    // deleted since it was read doesn't match, which cancels the whole thing.
    await prisma.$transaction(plan.moves.map((move) => prisma.workoutSession.update({
      where: { sessionId: move.sessionId, userId, completed: false, date: move.from },
      data: { date: move.to, weekNumber: getWeekNumber(parseDateOnly(move.to)) },
    })));
  } catch (err) {
    if ((err as { code?: string }).code !== 'P2025') throw err; // P2025: no matching row
    return NextResponse.json({ error: 'This workout just changed. Refresh and try again.' }, { status: 409 });
  }
  return NextResponse.json({ mode: plan.mode, moves: plan.moves });
}

export async function DELETE(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const url = new URL(request.url);
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) {
    return NextResponse.json({ error: 'sessionId required' }, { status: 400 });
  }

  await prisma.workoutSession.deleteMany({
    where: { userId, sessionId },
  });

  return NextResponse.json({ success: true });
}
