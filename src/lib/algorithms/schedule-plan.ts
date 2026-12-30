// Decides which dates get a workout and what happens to the sessions already
// there. Pure: dates are "YYYY-MM-DD" strings and "today" is passed in, so
// nothing here depends on the clock, the server's timezone or the database.

const DAY_MS = 86_400_000;

export interface ScheduleOptions {
  /** Replace sessions from today on that haven't been started, instead of leaving any existing session alone. */
  replaceIncomplete?: boolean;
  /** How many Sunday-to-Saturday weeks to cover, counting the current one. */
  weeks?: number;
  /** The user's current date. Defaults to the server's. */
  today?: string;
}

export interface ExistingSession {
  id: string;
  date: string;
  name: string;
  splitDay: string;
  completed: boolean;
  isDeload?: boolean;
  exercises: unknown; // JSON string, as stored
  duration?: number | null;
  notes?: string | null;
  cardioLog?: string | null;
}

export interface CardioSessionInput {
  /** 0 = Sunday of the current week, 6 = Saturday, 7–13 = next week. */
  dayOffset: number;
  name: string;
  durationMinutes?: number;
  notes?: string;
}

export interface SessionRef {
  date: string;
  name: string;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date.slice(0, 10)) + days * DAY_MS).toISOString().slice(0, 10);
}

const weekday = (date: string) => new Date(Date.parse(date.slice(0, 10))).getUTCDay();
const day = (session: { date: string }) => session.date.slice(0, 10);

/** The Sunday and Saturday that bound the scheduled weeks. */
export function scheduleWindow(today: string, weeks = 1): { start: string; end: string } {
  const start = addDays(today, -weekday(today));
  return { start, end: addDays(start, weeks * 7 - 1) };
}

export const isCardio = (session: { splitDay: string }) => session.splitDay === 'cardio';

/** Started or finished, so it holds something the user did and must never be deleted. */
export function hasProgress(session: ExistingSession): boolean {
  if (session.completed) return true;
  if (session.cardioLog && !['[]', '{}', 'null', '""'].includes(session.cardioLog.trim())) return true;
  let exercises = session.exercises;
  // Older rows can be double-encoded.
  for (let i = 0; i < 2 && typeof exercises === 'string'; i++) {
    try { exercises = JSON.parse(exercises); } catch { return true; } // Unreadable: assume it matters.
  }
  if (!Array.isArray(exercises)) return false;
  return exercises.some((e) => Array.isArray(e?.sets)
    && e.sets.some((s: { completed?: boolean; actualReps?: number; actualWeight?: number } | null) =>
      s?.completed || s?.actualReps != null || s?.actualWeight != null));
}

/**
 * Which dates need a lifting session, which existing sessions they replace, and
 * which stay. `existing` is every session inside scheduleWindow().
 */
export function planLiftingDays<T extends ExistingSession>({ today, weeks = 1, offsets, existing, replaceIncomplete = false }: {
  today: string;
  weeks?: number;
  offsets: number[];
  existing: T[];
  replaceIncomplete?: boolean;
}): { dates: string[]; replaceable: T[]; kept: T[] } {
  const { start } = scheduleWindow(today, weeks);
  const trainingDates = Array.from({ length: weeks }, (_, week) =>
    offsets.map((offset) => addDays(start, week * 7 + offset))).flat();

  if (!replaceIncomplete) {
    // Fill the gaps: any session on a training date, of any kind, keeps that date.
    const kept = trainingDates.flatMap((date) => existing.find((s) => day(s) === date) ?? []);
    const taken = new Set(kept.map(day));
    return { dates: trainingDates.filter((date) => !taken.has(date)), replaceable: [], kept };
  }

  const isReplaceable = (s: T) => day(s) >= today && !isCardio(s) && !hasProgress(s);
  // Cardio sits alongside lifting, so only a started or finished lift takes a date.
  const taken = new Set(existing.filter((s) => !isCardio(s) && hasProgress(s)).map(day));
  return {
    dates: trainingDates.filter((date) => date >= today && !taken.has(date)),
    replaceable: existing.filter(isReplaceable),
    // Missed sessions from before today also stay in the log, but aren't part of the plan.
    kept: existing.filter((s) => !isReplaceable(s) && (day(s) >= today || hasProgress(s))),
  };
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Where each requested cardio session goes. A day that has already passed moves
 * to the same day next week if that is covered; otherwise it is skipped. New
 * cardio replaces cardio on the same date that hasn't been started, so changing
 * a run's length works; an identical one is left alone.
 */
export function planCardio<T extends ExistingSession>({ today, weeks = 1, requests, existing, onlyFreeDays = false }: {
  today: string;
  weeks?: number;
  requests: CardioSessionInput[];
  existing: T[];
  /** Skip any date that already has a session of any kind. */
  onlyFreeDays?: boolean;
}): { create: Array<{ date: string; input: CardioSessionInput }>; replace: T[]; unchanged: T[]; skipped: SessionRef[] } {
  const { start, end } = scheduleWindow(today, weeks);
  const create: Array<{ date: string; input: CardioSessionInput }> = [];
  const unchanged: T[] = [];
  const skipped: SessionRef[] = [];

  for (const input of requests) {
    const offset = Math.min(Math.max(Math.round(input.dayOffset), 0), weeks * 7 - 1);
    let date = addDays(start, offset);
    if (date < today && addDays(date, 7) <= end) date = addDays(date, 7);
    if (date < today) {
      skipped.push({ date, name: input.name });
      continue;
    }
    if (create.some((c) => c.date === date && (onlyFreeDays || sameName(c.input.name, input.name)))) continue;

    const onDate = existing.filter((s) => day(s) === date);
    if (onlyFreeDays && onDate.length > 0) continue;
    const same = onDate.find((s) => sameName(s.name, input.name) && (
      hasProgress(s) || (
        (input.durationMinutes === undefined || input.durationMinutes === s.duration)
        && (input.notes === undefined || input.notes === s.notes)
      )));
    if (same) {
      if (!unchanged.includes(same)) unchanged.push(same);
      continue;
    }
    create.push({ date, input });
  }

  const newDates = new Set(create.map((c) => c.date));
  const replace = existing.filter((s) =>
    isCardio(s) && newDates.has(day(s)) && !hasProgress(s) && !unchanged.includes(s));
  return { create, replace, unchanged, skipped };
}

/**
 * Checked again at the moment of deleting: `current` is the sessions about to be
 * replaced as they are now, `rows` the new ones. A session started since the
 * plan was made survives, and its replacement is dropped by the same rules as
 * above: a started lift takes its date, started cardio only blocks cardio with
 * the same name.
 */
export function recheckReplacement<T extends ExistingSession, R extends SessionRef & { splitDay: string }>(
  current: T[],
  rows: R[],
): { deleteIds: string[]; survivors: T[]; create: R[] } {
  const survivors = current.filter(hasProgress);
  return {
    deleteIds: current.filter((s) => !hasProgress(s)).map((s) => s.id),
    survivors,
    create: rows.filter((row) => !survivors.some((s) =>
      day(s) === day(row) && isCardio(s) === isCardio(row) && (!isCardio(s) || sameName(s.name, row.name)))),
  };
}

export interface ScheduleOutcome {
  created: SessionRef[];
  replaced: SessionRef[];
  /** Left exactly as they were. */
  kept: Array<SessionRef & { completed: boolean; started: boolean }>;
  /** Cardio that couldn't be placed because its day has passed. */
  skipped: SessionRef[];
}

export const scheduleChanged = (o: ScheduleOutcome) => o.created.length > 0 || o.replaced.length > 0;

/** What the coach is told, and repeats to the user: only what really happened. */
export function describeSchedule(outcome: ScheduleOutcome): string {
  const section = (title: string, sessions: SessionRef[]) => {
    if (sessions.length === 0) return [];
    const lines = [...sessions]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((s) => `- ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][weekday(s.date)]} ${day(s)}: ${s.name}`);
    return [`${title} (${sessions.length}):\n${lines.join('\n')}`];
  };
  const { created, replaced, kept, skipped } = outcome;
  return [
    ...(scheduleChanged(outcome) ? [] : ['No workouts were changed: nothing was added or replaced.']),
    ...section('Newly scheduled', created),
    ...section('Removed and replaced by the new plan', replaced),
    ...section('Kept, already completed', kept.filter((s) => s.completed)),
    ...section('Kept, already started', kept.filter((s) => !s.completed && s.started)),
    ...section('Already scheduled, left as is', kept.filter((s) => !s.completed && !s.started)),
    ...section('Not scheduled, that day has passed', skipped),
  ].join('\n\n');
}

// ---------------------------------------------------------- training days

/**
 * The user's chosen training weekdays as Sunday-based offsets (0=Sun..6=Sat).
 * Stored trainingDays is Mon=1..Sun=7, comma-separated ("1,2,4,5").
 * Unparseable or empty input returns [] so callers can fall back.
 */
export function parseTrainingDays(trainingDays: string | null | undefined): number[] {
  if (!trainingDays) return [];
  const offsets = new Set<number>();
  for (const part of trainingDays.split(',')) {
    const day = Number(part.trim());
    if (Number.isInteger(day) && day >= 1 && day <= 7) offsets.add(day % 7);
  }
  return [...offsets].sort((a, b) => a - b);
}

/**
 * Exactly the days the user picked, when they picked any. The split's fixed
 * offsets are only a fallback for profiles that predate the day picker
 * (trainingDays missing) — a 2-day user gets 2 sessions, not the split's 3.
 */
export function resolveTrainingOffsets(
  trainingDays: string | null | undefined,
  fallbackOffsets: number[],
): number[] {
  const picked = parseTrainingDays(trainingDays);
  return picked.length > 0 ? picked : fallbackOffsets;
}

// --------------------------------------------------------------- marathon

/**
 * Marathon is not a preset goal: onboarding saves goal='ai_coach' with the
 * stated goal in aiCoachGoal ("Train for a marathon while keeping my
 * strength…", or the user's own words). The generator keys off that text so
 * a marathon week includes running without waiting for a coach chat.
 */
export function isMarathonGoal(goal: string | null | undefined, aiCoachGoal: string | null | undefined): boolean {
  return goal === 'ai_coach' && /marathon|26\.2/i.test(aiCoachGoal ?? '');
}

export interface MarathonWeekLayout {
  /** Sunday-based offsets that get a strength session. */
  liftingOffsets: number[];
  /** Run sessions for one week; dayOffset is Sunday-based (0=Sun..6=Sat). */
  runs: CardioSessionInput[];
}

const EASY_RUN_NOTES =
  'Easy run at a conversational pace — you should be able to talk in full sentences the whole way. If you are gasping, slow down. Walk breaks are fine.';
const LONGER_RUN_NOTES =
  'Your longer run this week. Keep it easy and conversational the whole way — slower than you think. Walk breaks are fine; finishing comfortably matters more than pace.';

/**
 * How a marathon week splits the user's training days between running and
 * strength. Total sessions never exceed the days picked: 2 days = 1 longer
 * run + 1 strength, 3 = 2 runs + 1 strength, 4 = 2 + 2, 5 = 3 runs + 2
 * strength, 6 = 4 runs + 2 strength. The longer run lands on the last
 * training day; the rest alternate easy run / strength backwards from it,
 * so the day before the longer run is never a lifting day when it can be
 * an easy run instead.
 *
 * Durations scale with experience and grow gently with completed runs
 * (+5 minutes every two finished runs, capped) instead of jumping.
 */
export function marathonWeekLayout(
  offsets: number[],
  experienceLevel: string,
  completedRuns = 0,
): MarathonWeekLayout {
  const days = [...new Set(offsets)].sort((a, b) => a - b);
  if (days.length === 0) return { liftingOffsets: [], runs: [] };

  const strengthCount = days.length <= 3 ? 1 : 2;
  const runCount = Math.min(4, days.length - strengthCount);
  const used = days.slice(0, strengthCount + runCount);

  const base = experienceLevel === 'advanced'
    ? { easy: 45, longer: 100 }
    : experienceLevel === 'intermediate'
      ? { easy: 35, longer: 70 }
      : { easy: 25, longer: 45 };
  const growthSteps = Math.floor(Math.max(0, completedRuns) / 2);
  const easyMinutes = base.easy + Math.min(15, growthSteps * 5);
  const longerMinutes = base.longer + Math.min(30, growthSteps * 5);

  const longerDay = used[used.length - 1];
  const rest = used.slice(0, -1);
  let easyLeft = runCount - 1;
  let strengthLeft = strengthCount;
  const liftingOffsets: number[] = [];
  const runs: CardioSessionInput[] = [{
    dayOffset: longerDay, name: 'Longer Run', durationMinutes: longerMinutes, notes: LONGER_RUN_NOTES,
  }];
  // Fill backwards from the longer run, alternating easy / strength.
  let preferEasy = true;
  for (let i = rest.length - 1; i >= 0; i--) {
    const takeEasy = easyLeft > 0 && (preferEasy || strengthLeft === 0);
    if (takeEasy) {
      runs.push({ dayOffset: rest[i], name: 'Easy Run', durationMinutes: easyMinutes, notes: EASY_RUN_NOTES });
      easyLeft--;
    } else {
      liftingOffsets.push(rest[i]);
      strengthLeft--;
    }
    preferEasy = !preferEasy;
  }
  return {
    liftingOffsets: liftingOffsets.sort((a, b) => a - b),
    runs: runs.sort((a, b) => a.dayOffset - b.dayOffset),
  };
}

// ------------------------------------------------------- shift / pause plan

/** Longest a coach schedule shift may push workouts out, in days. */
export const SCHEDULE_SHIFT_MAX_DAYS = 21;

export interface ScheduleShiftMove<T extends ExistingSession> {
  session: T;
  from: string;
  to: string;
}

export interface ScheduleShiftPlan<T extends ExistingSession> {
  /** Days every moved session shifts by (0 when nothing moves). */
  deltaDays: number;
  moves: Array<ScheduleShiftMove<T>>;
  /** Completed, started, or past sessions in the window: never moved. */
  kept: T[];
  /** Why nothing moves, when moves is empty; null otherwise. */
  reason: string | null;
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(day({ date: to })) - Date.parse(day({ date: from }))) / DAY_MS);

/**
 * Moving the whole upcoming plan out — flu, travel, a busy stretch — without
 * regenerating it. Every session from today on that hasn't been started
 * shifts by the same number of days, so spacing and order survive; completed,
 * started and past sessions never move. `pauseUntil` ("no workouts before
 * this date") shifts so the earliest upcoming session lands on that date.
 * A shifted lift that would land on a kept lift (or cardio on kept cardio of
 * the same name) bumps a day at a time until the day is free, so two lifts
 * never stack.
 */
export function planScheduleShift<T extends ExistingSession>({ today, existing, shiftDays, pauseUntil }: {
  today: string;
  existing: T[];
  shiftDays?: number;
  pauseUntil?: string;
}): ScheduleShiftPlan<T> {
  const upcoming = existing.filter((s) => day(s) >= today);
  const kept = upcoming.filter(hasProgress);
  const movable = upcoming.filter((s) => !hasProgress(s))
    .sort((a, b) => day(a).localeCompare(day(b)));

  if (movable.length === 0) {
    return { deltaDays: 0, moves: [], kept, reason: 'There are no upcoming unstarted workouts to move.' };
  }

  let delta: number;
  if (pauseUntil !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pauseUntil) || Number.isNaN(Date.parse(pauseUntil))) {
      return { deltaDays: 0, moves: [], kept, reason: `"${pauseUntil}" is not a valid date to pause until.` };
    }
    delta = daysBetween(day(movable[0]), pauseUntil);
    if (delta <= 0) {
      return { deltaDays: 0, moves: [], kept, reason: `The next workout is already on or after ${pauseUntil}, so nothing needed moving.` };
    }
  } else {
    delta = Math.round(shiftDays ?? 0);
    if (!Number.isFinite(delta) || delta <= 0) {
      return { deltaDays: 0, moves: [], kept, reason: 'No shift was requested, so nothing was moved.' };
    }
  }
  if (delta > SCHEDULE_SHIFT_MAX_DAYS) {
    return {
      deltaDays: 0, moves: [], kept,
      reason: `That would push workouts out by ${delta} days; the most I can shift a plan at once is ${SCHEDULE_SHIFT_MAX_DAYS} days. Ask for a shorter shift, or a fresh plan for when you're back.`,
    };
  }

  const occupied = new Set(kept.map((s) => `${day(s)}|${isCardio(s) ? `cardio:${s.name.trim().toLowerCase()}` : 'lift'}`));
  const moves: Array<ScheduleShiftMove<T>> = [];
  for (const session of movable) {
    const key = (date: string) => `${date}|${isCardio(session) ? `cardio:${session.name.trim().toLowerCase()}` : 'lift'}`;
    let to = addDays(day(session), delta);
    while (occupied.has(key(to))) to = addDays(to, 1);
    occupied.add(key(to));
    moves.push({ session, from: session.date, to });
  }
  return { deltaDays: delta, moves, kept, reason: null };
}
