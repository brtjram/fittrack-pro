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
