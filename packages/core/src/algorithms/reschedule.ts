import { shiftDate } from './energy-balance';

// Moving a planned workout to another day. Shared by the app, to say what will
// happen before the tap, and the server, which decides.
//
// If the target day already has a workout:
//  - moving a workout planned for a later day swaps the two, so both days keep
//    one workout each;
//  - moving today's or a missed workout stacks them on the target day. Swapping
//    would put the other workout on a day the user just said they can't train,
//    or on one that has already passed.
// Only a single lifting workout that hasn't been started can be swapped. Cardio
// sits alongside lifting, so it never causes a swap.

/** The last day a workout can move to, counted from today. */
export const RESCHEDULE_MAX_DAYS = 28;

export interface ReschedulableSession {
  sessionId: string;
  date: string;
  name: string;
  splitDay: string;
  completed: boolean;
  exercises: unknown; // an array, or the JSON string the database stores
}

export type RescheduleBlock = 'not_found' | 'completed' | 'invalid_date' | 'past_date' | 'too_far';

export interface DateMove {
  sessionId: string;
  from: string; // as stored, so a write can check nothing changed in between
  to: string;
}

export type ReschedulePlan<T> =
  | { ok: false; reason: RescheduleBlock }
  | {
    ok: true;
    mode: 'unchanged' | 'move' | 'swap' | 'stack';
    moves: DateMove[];
    /** Workouts already on the target day: the one swapped out, or those stacked with. */
    others: T[];
  };

export const RESCHEDULE_ERRORS: Record<RescheduleBlock, string> = {
  not_found: 'This workout no longer exists.',
  completed: 'This workout is finished, so it stays on the day you did it.',
  invalid_date: 'Pick a valid date.',
  past_date: 'Pick today or a later day.',
  too_far: `Pick a day within the next ${RESCHEDULE_MAX_DAYS} days.`,
};

const day = (session: { date: string }) => session.date.slice(0, 10);

export function isCalendarDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(date);
  // Some engines roll "2026-02-30" over to March instead of rejecting it.
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

function isStarted(session: ReschedulableSession): boolean {
  let exercises = session.exercises;
  // Older rows can be double-encoded.
  for (let i = 0; i < 2 && typeof exercises === 'string'; i++) {
    try { exercises = JSON.parse(exercises); } catch { return true; } // Unreadable: leave it where it is.
  }
  if (!Array.isArray(exercises)) return false;
  return exercises.some((e) => Array.isArray(e?.sets)
    && e.sets.some((s: { completed?: boolean; actualReps?: number | null; actualWeight?: number | null } | null) =>
      s?.completed || s?.actualReps != null || s?.actualWeight != null));
}

/** `sessions` must include the one being moved and everything on the target day. */
export function planReschedule<T extends ReschedulableSession>({ sessions, sessionId, to, today }: {
  sessions: T[];
  sessionId: string;
  to: string;
  today: string;
}): ReschedulePlan<T> {
  const session = sessions.find((s) => s.sessionId === sessionId);
  if (!session) return { ok: false, reason: 'not_found' };
  if (session.completed) return { ok: false, reason: 'completed' };
  if (!isCalendarDate(to)) return { ok: false, reason: 'invalid_date' };
  // Before the range checks, so repeating a request that already went through
  // succeeds without swapping back.
  if (day(session) === to) return { ok: true, mode: 'unchanged', moves: [], others: [] };
  if (to < today) return { ok: false, reason: 'past_date' };
  if (to > shiftDate(today, RESCHEDULE_MAX_DAYS)) return { ok: false, reason: 'too_far' };

  const move: DateMove = { sessionId, from: session.date, to };
  const isLift = (s: T) => s.splitDay !== 'cardio';
  const others = isLift(session) ? sessions.filter((s) => s.sessionId !== sessionId && day(s) === to && isLift(s)) : [];
  if (others.length === 0) return { ok: true, mode: 'move', moves: [move], others };

  const [other] = others;
  if (day(session) > today && others.length === 1 && !other.completed && !isStarted(other)) {
    return { ok: true, mode: 'swap', moves: [move, { sessionId: other.sessionId, from: other.date, to: day(session) }], others };
  }
  return { ok: true, mode: 'stack', moves: [move], others };
}
