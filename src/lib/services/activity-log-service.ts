import { prisma } from '@/lib/prisma';
import { toDateString } from '@/lib/utils';
import {
  ACTIVITY_LABELS,
  activityAcknowledgement,
  creditActivities,
  formatOffPlanForCoach,
  isOffPlanActivity,
  isSameActivity,
  shiftDate,
  type ActivityLog,
  type PlannedSession,
} from '@fittrack/core';

// Off-plan exercise: logged by hand or imported from Apple Health workouts.
// The rules (what counts, what swaps for planned cardio, what is the same
// session seen twice) live in packages/core off-plan-activity.ts; this file
// is storage plus marking a swapped planned session done.
//
// Nothing here touches DailyActivity: the deficit graph already counts the
// day's Apple Health active energy, which includes this workout, so an
// activity log must never add calories of its own.

type ActivityRow = {
  id: string;
  date: string;
  type: string;
  durationMin: number;
  distanceKm: number | null;
  intensity: string | null;
  source: string;
  startedAt: string | null;
  externalId: string | null;
  notes: string | null;
  createdAt: Date;
};

function toActivityLog(row: ActivityRow): ActivityLog {
  return {
    id: row.id,
    date: row.date,
    type: row.type as ActivityLog['type'],
    durationMin: row.durationMin,
    distanceKm: row.distanceKm,
    intensity: row.intensity as ActivityLog['intensity'],
    source: row.source === 'healthkit' ? 'healthkit' : 'manual',
    startedAt: row.startedAt,
    externalId: row.externalId,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
  };
}

async function plannedSessionsBetween(userId: string, start: string, end: string): Promise<PlannedSession[]> {
  const sessions = await prisma.workoutSession.findMany({
    where: { userId, date: { gte: start, lte: end } },
    select: { sessionId: true, date: true, name: true, splitDay: true, completed: true, duration: true, cardioLog: true },
  });
  return sessions.map((s) => ({ ...s, date: s.date.slice(0, 10) }));
}

export interface LoggedActivity {
  activity: ActivityLog;
  offPlan: boolean;
  acknowledgement: string;
  /** Planned cardio session this activity replaced, if any. */
  satisfiedSessionId: string | null;
  /** True when this session was already logged (by hand or via Apple Health). */
  duplicate: boolean;
}

/**
 * Saves one activity, unless the same session is already there. A cardio
 * activity that stands in for planned cardio that day marks that session
 * done (cardioLog records the swap), so nothing nags the user to do both.
 */
export async function logActivity(userId: string, input: ActivityLog): Promise<LoggedActivity> {
  const [sameDay, plannedThatDay] = await Promise.all([
    prisma.activityLog.findMany({ where: { userId, date: input.date } }),
    plannedSessionsBetween(userId, input.date, input.date),
  ]);
  const offPlan = isOffPlanActivity(input, plannedThatDay);

  const existing = sameDay.map(toActivityLog).find((row) => isSameActivity(row, input));
  if (existing) {
    return {
      activity: existing,
      offPlan,
      acknowledgement: `Already logged — that ${ACTIVITY_LABELS[existing.type].toLowerCase()} counts. No need to add it twice.`,
      satisfiedSessionId: null,
      duplicate: true,
    };
  }

  const created = await prisma.activityLog.create({
    data: {
      userId,
      date: input.date,
      type: input.type,
      durationMin: input.durationMin,
      distanceKm: input.distanceKm ?? null,
      intensity: input.intensity ?? null,
      source: input.source,
      startedAt: input.startedAt ?? null,
      externalId: input.externalId ?? null,
      notes: input.notes ?? null,
    },
  });
  const activity = toActivityLog(created);

  // Only this activity against today's plan: earlier activities already had
  // their chance to satisfy a session when they were logged.
  const { satisfied } = creditActivities({ activities: [activity], plannedSessions: plannedThatDay });
  let satisfiedSessionId: string | null = null;
  let satisfiedName: string | null = null;
  if (satisfied.length > 0) {
    const session = plannedThatDay.find((s) => s.sessionId === satisfied[0].sessionId)!;
    satisfiedSessionId = session.sessionId;
    satisfiedName = session.name;
    await prisma.workoutSession.updateMany({
      // Still incomplete, or someone finished it in between — leave that alone.
      where: { userId, sessionId: session.sessionId, completed: false },
      data: {
        completed: true,
        duration: activity.durationMin,
        cardioLog: JSON.stringify({
          type: 'swap',
          activityId: activity.id,
          activityType: activity.type,
          durationMin: activity.durationMin,
          plannedDurationMin: session.duration ?? null,
          note: `${ACTIVITY_LABELS[activity.type]} instead`,
        }),
      },
    });
  }

  return {
    activity,
    offPlan,
    acknowledgement: activityAcknowledgement(activity, {
      satisfiedPlannedName: satisfiedName,
      isToday: input.date === toDateString(),
    }),
    satisfiedSessionId,
    duplicate: false,
  };
}

/** Apple Health import: each workout through logActivity, so dedupe and swaps apply. */
export async function importActivities(userId: string, inputs: ActivityLog[]): Promise<{
  created: LoggedActivity[];
  duplicates: number;
}> {
  const created: LoggedActivity[] = [];
  let duplicates = 0;
  for (const input of inputs) {
    const result = await logActivity(userId, input);
    if (result.duplicate) duplicates++;
    else created.push(result);
  }
  return { created, duplicates };
}

export async function listActivities(userId: string, startDate: string, endDate: string): Promise<ActivityLog[]> {
  const rows = await prisma.activityLog.findMany({
    where: { userId, date: { gte: startDate, lte: endDate } },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    take: 500,
  });
  return rows.map(toActivityLog);
}

/**
 * Deletes a log. If it had swapped in for planned cardio, that session goes
 * back to not-done — deleting the swim shouldn't leave a run marked done
 * that never happened.
 */
export async function deleteActivity(userId: string, id: string): Promise<boolean> {
  const row = await prisma.activityLog.findFirst({ where: { userId, id } });
  if (!row) return false;

  const sessions = await prisma.workoutSession.findMany({
    where: { userId, date: row.date, splitDay: 'cardio', completed: true },
    select: { id: true, cardioLog: true },
  });
  for (const session of sessions) {
    let swap: { activityId?: string; plannedDurationMin?: number | null } | null = null;
    try { swap = session.cardioLog ? JSON.parse(session.cardioLog) : null; } catch { swap = null; }
    if (swap?.activityId === id) {
      await prisma.workoutSession.update({
        where: { id: session.id },
        data: { completed: false, cardioLog: null, duration: swap.plannedDurationMin ?? null },
      });
    }
  }
  await prisma.activityLog.delete({ where: { id: row.id } });
  return true;
}

/**
 * Recent off-plan exercise for the coach's per-user context block, or null.
 * Never throws: before the ActivityLog migration runs, chat must keep
 * working without this block rather than failing outright.
 */
export async function getOffPlanCoachContext(userId: string): Promise<string | null> {
  try {
    const today = toDateString();
    const since = shiftDate(today, -6);
    const [activities, plannedSessions] = await Promise.all([
      listActivities(userId, since, today),
      plannedSessionsBetween(userId, since, today),
    ]);
    return formatOffPlanForCoach({ activities, plannedSessions, today });
  } catch (err) {
    console.error('[activity-log] coach context unavailable:', err);
    return null;
  }
}
