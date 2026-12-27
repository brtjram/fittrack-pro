// Off-plan workouts: exercise the user did that wasn't the planned session
// (a swim instead of a run, a hike on a rest day). Logging one should count
// toward the week instead of leaving the planned session hanging over them.
//
// Shared by the app (picker, Train/Today copy), the server (validation,
// marking planned cardio satisfied, coach context) and the evals. Plain
// language throughout: easy / moderate / hard, never zone numbers.
//
// Calories are deliberately not part of an activity log. The deficit graph
// already counts the day's active energy from Apple Health, which includes
// this workout; adding activity calories on top would count it twice.

import { shiftDate } from './energy-balance';
import { isCalendarDate } from './reschedule';

export const ACTIVITY_TYPES = [
  'swim', 'run', 'cycle', 'row', 'hike', 'walk', 'yoga', 'sports', 'strength', 'other',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export const ACTIVITY_LABELS: Record<ActivityType, string> = {
  swim: 'Swim',
  run: 'Run',
  cycle: 'Cycle',
  row: 'Row',
  hike: 'Hike',
  walk: 'Walk',
  yoga: 'Yoga',
  sports: 'Sports',
  strength: 'Strength',
  other: 'Other',
};

// 'cardio' can stand in for planned cardio. Yoga is a training day but not a
// cardio swap — a gentle stretch shouldn't quietly cancel a run.
export type ActivityKind = 'cardio' | 'strength' | 'mobility';
export const ACTIVITY_CATEGORY: Record<ActivityType, ActivityKind> = {
  swim: 'cardio', run: 'cardio', cycle: 'cardio', row: 'cardio', hike: 'cardio',
  walk: 'cardio', sports: 'cardio', other: 'cardio',
  strength: 'strength', yoga: 'mobility',
};

export type ActivityIntensity = 'easy' | 'moderate' | 'hard';
export type ActivitySource = 'manual' | 'healthkit';

export interface ActivityLog {
  id?: string;
  date: string; // YYYY-MM-DD, the user's local day
  type: ActivityType;
  durationMin: number;
  distanceKm?: number | null;
  intensity?: ActivityIntensity | null;
  source: ActivitySource;
  // When it started (ISO), when known. Only used to tell two real sessions
  // apart from the same session logged twice.
  startedAt?: string | null;
  // Stable id from Apple Health, so re-syncing imports nothing twice.
  externalId?: string | null;
  notes?: string | null;
  createdAt?: string;
}

// The slice of a planned session the credit rules need.
export interface PlannedSession {
  sessionId: string;
  date: string;
  name: string;
  splitDay: string; // 'cardio' for standalone cardio, anything else is lifting
  completed: boolean;
  duration?: number | null; // planned minutes, for cardio
  cardioLog?: string | null; // JSON; a swap records {type:'swap', activityId, ...}
}

// A cardio activity this long counts toward the week's cardio. Shorter still
// counts as a training day (below), it just doesn't replace a cardio session.
export const CARDIO_CREDIT_MIN_MINUTES = 20;
// Anything at least this long makes the day a training day.
export const TRAINING_DAY_MIN_MINUTES = 10;

export function isActivityType(value: unknown): value is ActivityType {
  return typeof value === 'string' && (ACTIVITY_TYPES as readonly string[]).includes(value);
}

export type ActivityValidation =
  | { ok: true; value: ActivityLog }
  | { ok: false; error: string };

/**
 * Checks one activity from the app or an Apple Health import. `today` is the
 * user's local date; one day of slack covers a phone ahead of the server.
 * Unknown fields (calories included) are dropped, never stored.
 */
export function validateActivityInput(raw: unknown, { today }: { today: string }): ActivityValidation {
  const input = (raw ?? {}) as Record<string, unknown>;
  if (!isActivityType(input.type)) {
    return { ok: false, error: 'Pick an activity type.' };
  }
  if (!isCalendarDate(input.date)) {
    return { ok: false, error: 'Pick a valid date.' };
  }
  if (input.date > shiftDate(today, 1)) {
    return { ok: false, error: "That date is in the future — log it after you've done it." };
  }
  if (input.date < shiftDate(today, -366 * 5)) {
    return { ok: false, error: 'That date is too far back to log.' };
  }
  const durationMin = Math.round(Number(input.durationMin));
  if (!Number.isFinite(durationMin) || durationMin < 1 || durationMin > 24 * 60) {
    return { ok: false, error: 'How long was it? Enter minutes between 1 and 1440.' };
  }
  let distanceKm: number | null = null;
  if (input.distanceKm !== undefined && input.distanceKm !== null && input.distanceKm !== '') {
    distanceKm = Number(input.distanceKm);
    if (!Number.isFinite(distanceKm) || distanceKm <= 0 || distanceKm > 1000) {
      return { ok: false, error: 'Distance looks off — enter kilometres, or leave it blank.' };
    }
    distanceKm = Math.round(distanceKm * 100) / 100;
  }
  let intensity: ActivityIntensity | null = null;
  if (input.intensity !== undefined && input.intensity !== null && input.intensity !== '') {
    if (input.intensity !== 'easy' && input.intensity !== 'moderate' && input.intensity !== 'hard') {
      return { ok: false, error: 'Intensity is easy, moderate or hard.' };
    }
    intensity = input.intensity;
  }
  const source: ActivitySource = input.source === 'healthkit' ? 'healthkit' : 'manual';
  const startedAt = typeof input.startedAt === 'string' && !Number.isNaN(Date.parse(input.startedAt))
    ? new Date(input.startedAt).toISOString()
    : null;
  const externalId = typeof input.externalId === 'string' && input.externalId.trim()
    ? input.externalId.trim().slice(0, 200)
    : null;
  const notes = typeof input.notes === 'string' && input.notes.trim()
    ? input.notes.trim().slice(0, 500)
    : null;
  return {
    ok: true,
    value: {
      date: input.date, type: input.type, durationMin, distanceKm, intensity,
      source, startedAt, externalId, notes,
    },
  };
}

// Apple Health workout names (HKWorkoutActivityType, as react-native-health
// reports them) onto our types. Anything unrecognised is 'other' rather than
// dropped: the user did exercise, and it should still count.
const HEALTHKIT_TYPES: Record<string, ActivityType> = {
  swimming: 'swim', swim: 'swim',
  running: 'run', run: 'run',
  cycling: 'cycle', cycle: 'cycle',
  rowing: 'row', row: 'row',
  hiking: 'hike', hike: 'hike',
  walking: 'walk', walk: 'walk',
  yoga: 'yoga', mindandbody: 'yoga', flexibility: 'yoga', pilates: 'yoga',
  traditionalstrengthtraining: 'strength', functionalstrengthtraining: 'strength',
  coretraining: 'strength', strengthtraining: 'strength',
  soccer: 'sports', basketball: 'sports', tennis: 'sports', badminton: 'sports',
  squash: 'sports', racquetball: 'sports', tabletennis: 'sports', volleyball: 'sports',
  baseball: 'sports', softball: 'sports', football: 'sports', americanfootball: 'sports',
  rugby: 'sports', hockey: 'sports', lacrosse: 'sports', cricket: 'sports',
  martialarts: 'sports', boxing: 'sports', kickboxing: 'sports', wrestling: 'sports',
  climbing: 'sports', surfing: 'sports', paddlesports: 'sports', kayaking: 'sports',
  elliptical: 'other', stairclimbing: 'other', stairs: 'other', stepstraining: 'other',
  highintensityintervaltraining: 'other', crosstraining: 'other', dance: 'other',
  cooldown: 'other', preparationandrecovery: 'other', other: 'other',
};

export function mapHealthKitActivity(name: unknown): ActivityType {
  if (typeof name !== 'string') return 'other';
  const key = name.toLowerCase().replace(/[^a-z]/g, '');
  return HEALTHKIT_TYPES[key] ?? 'other';
}

// What a planned cardio session was asking for, from its name ("Easy Run").
// Null when the name is generic ("Zone 2 Cardio", "Incline Walk" is a walk) —
// generic cardio is matched by any cardio activity.
const PLANNED_KEYWORDS: [RegExp, ActivityType][] = [
  [/\b(swim|pool)\b/i, 'swim'],
  [/\b(run|jog|treadmill)\b/i, 'run'],
  [/\b(cycl|bike|spin)/i, 'cycle'],
  [/\brow/i, 'row'],
  [/\bhik/i, 'hike'],
  [/\bwalk/i, 'walk'],
  [/\byoga\b/i, 'yoga'],
];

export function plannedCardioType(name: string): ActivityType | null {
  for (const [pattern, type] of PLANNED_KEYWORDS) {
    if (pattern.test(name)) return type;
  }
  return null;
}

/**
 * Off-plan = nothing planned that day matches what they did. A swim on a day
 * with a planned run is off-plan (and swaps in for it); a run on a run day,
 * or any cardio on a generic cardio day, is on-plan. Strength matches a
 * planned lifting day.
 */
export function isOffPlanActivity(activity: ActivityLog, plannedThatDay: PlannedSession[]): boolean {
  const category = ACTIVITY_CATEGORY[activity.type];
  return !plannedThatDay.some((session) => {
    if (session.splitDay === 'cardio') {
      if (category !== 'cardio') return false;
      const wanted = plannedCardioType(session.name);
      return wanted === null || wanted === activity.type;
    }
    return category === 'strength';
  });
}

// The same session seen twice: logged by hand and imported from Apple Health
// (a Garmin swim lands in both). Same type and day, durations close, and —
// when both start times are known — starts close too, so a morning and an
// evening swim stay two sessions.
export function isSameActivity(a: ActivityLog, b: ActivityLog): boolean {
  if (a.externalId && b.externalId && a.externalId === b.externalId) return true;
  if (a.type !== b.type || a.date !== b.date) return false;
  const tolerance = Math.max(10, Math.round(Math.max(a.durationMin, b.durationMin) * 0.25));
  if (Math.abs(a.durationMin - b.durationMin) > tolerance) return false;
  if (a.startedAt && b.startedAt) {
    const gapMs = Math.abs(Date.parse(a.startedAt) - Date.parse(b.startedAt));
    if (gapMs > 3 * 60 * 60 * 1000) return false;
  }
  return true;
}

/**
 * One credit per real session. The hand-logged copy wins (it carries the
 * intensity/distance the user chose to add); otherwise the earliest.
 */
export function dedupeActivityLogs(logs: ActivityLog[]): ActivityLog[] {
  const ordered = [...logs].sort((a, b) =>
    (a.source === b.source ? 0 : a.source === 'manual' ? -1 : 1)
    || (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  const kept: ActivityLog[] = [];
  for (const log of ordered) {
    if (!kept.some((other) => isSameActivity(other, log))) kept.push(log);
  }
  return kept.sort((a, b) => a.date.localeCompare(b.date)
    || (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

export interface ActivityCredit {
  /** Deduped activities: one per real session. */
  credited: ActivityLog[];
  /** Planned cardio sessions an activity stands in for. */
  satisfied: { sessionId: string; activity: ActivityLog }[];
  /** Days that count as training: a credited activity, or a completed session. */
  trainingDays: string[];
  cardioCount: number; // credited cardio activities long enough to count
  strengthCount: number;
  offPlanCount: number;
}

// Long enough to stand in for this planned session: half the planned length
// (at least 10 minutes), or the usual cardio bar when no length was planned.
function satisfiesPlanned(activity: ActivityLog, session: PlannedSession): boolean {
  if (ACTIVITY_CATEGORY[activity.type] !== 'cardio') return false;
  const needed = session.duration
    ? Math.max(TRAINING_DAY_MIN_MINUTES, Math.ceil(session.duration / 2))
    : CARDIO_CREDIT_MIN_MINUTES;
  return activity.durationMin >= needed;
}

/**
 * What a set of activities earns against the plan. Planned cardio an
 * activity satisfies is reported, not mutated — the server marks it done,
 * the app just shows it. One activity satisfies at most one session.
 */
export function creditActivities({ activities, plannedSessions }: {
  activities: ActivityLog[];
  plannedSessions: PlannedSession[];
}): ActivityCredit {
  const credited = dedupeActivityLogs(activities);
  const plannedByDay = new Map<string, PlannedSession[]>();
  for (const session of plannedSessions) {
    const day = session.date.slice(0, 10);
    plannedByDay.set(day, [...(plannedByDay.get(day) ?? []), session]);
  }

  const satisfied: ActivityCredit['satisfied'] = [];
  const usedSessions = new Set<string>();
  for (const activity of credited) {
    const session = (plannedByDay.get(activity.date) ?? []).find((s) =>
      s.splitDay === 'cardio' && !s.completed && !usedSessions.has(s.sessionId)
      && satisfiesPlanned(activity, s));
    if (session) {
      usedSessions.add(session.sessionId);
      satisfied.push({ sessionId: session.sessionId, activity });
    }
  }

  const training = new Set<string>();
  for (const activity of credited) {
    if (activity.durationMin >= TRAINING_DAY_MIN_MINUTES) training.add(activity.date);
  }
  for (const session of plannedSessions) {
    if (session.completed) training.add(session.date.slice(0, 10));
  }

  return {
    credited,
    satisfied,
    trainingDays: [...training].sort(),
    cardioCount: credited.filter((a) =>
      ACTIVITY_CATEGORY[a.type] === 'cardio' && a.durationMin >= CARDIO_CREDIT_MIN_MINUTES).length,
    strengthCount: credited.filter((a) => a.type === 'strength').length,
    offPlanCount: credited.filter((a) =>
      isOffPlanActivity(a, plannedByDay.get(a.date) ?? [])).length,
  };
}

export interface WeekCredit {
  plannedCardio: number;
  doneCardio: number; // completed as planned, or swapped for an activity
  swappedCardio: number;
  extraCardio: number; // credited cardio beyond the plan
  trainingDays: number;
  strengthCount: number;
}

export function summarizeWeek({ activities, plannedSessions, weekStart, weekEnd }: {
  activities: ActivityLog[];
  plannedSessions: PlannedSession[];
  weekStart: string;
  weekEnd: string;
}): WeekCredit {
  const inWeek = (date: string) => date >= weekStart && date <= weekEnd;
  const weekActivities = activities.filter((a) => inWeek(a.date));
  const weekPlanned = plannedSessions.filter((s) => inWeek(s.date.slice(0, 10)));
  const credit = creditActivities({ activities: weekActivities, plannedSessions: weekPlanned });
  const plannedCardio = weekPlanned.filter((s) => s.splitDay === 'cardio');
  // A swap the server already marked done carries it in cardioLog; a swap
  // only the credit rules can see (session still incomplete) is in satisfied.
  const recordedSwaps = plannedCardio.filter((s) => {
    if (!s.completed || !s.cardioLog) return false;
    try { return JSON.parse(s.cardioLog)?.type === 'swap'; } catch { return false; }
  });
  const recordedSwapActivityIds = new Set(recordedSwaps.map((s) => {
    try { return JSON.parse(s.cardioLog!)?.activityId as string; } catch { return null; }
  }));
  const doneAsPlanned = plannedCardio.filter((s) => s.completed).length;
  // Extra = credited cardio that neither swapped in nor is simply the log of
  // a planned session done as planned that day.
  const swapActivities = new Set(credit.satisfied.map((s) => s.activity));
  const extraCardio = credit.credited.filter((a) =>
    ACTIVITY_CATEGORY[a.type] === 'cardio'
    && a.durationMin >= CARDIO_CREDIT_MIN_MINUTES
    && !swapActivities.has(a)
    && !(a.id && recordedSwapActivityIds.has(a.id))
    && !plannedCardio.some((s) => s.completed && s.date.slice(0, 10) === a.date
      && !isOffPlanActivity(a, [s]))).length;
  return {
    plannedCardio: plannedCardio.length,
    doneCardio: doneAsPlanned + credit.satisfied.length,
    swappedCardio: recordedSwaps.length + credit.satisfied.length,
    extraCardio,
    trainingDays: credit.trainingDays.length,
    strengthCount: credit.strengthCount,
  };
}

/** Training days in a row ending today — or yesterday, if today isn't done yet. */
export function trainingStreak(trainingDays: string[], today: string): number {
  const days = new Set(trainingDays);
  let cursor = days.has(today) ? today : shiftDate(today, -1);
  let streak = 0;
  while (days.has(cursor)) {
    streak++;
    cursor = shiftDate(cursor, -1);
  }
  return streak;
}

/** The line the app shows right after logging: what it counted as. */
export function activityAcknowledgement(activity: ActivityLog, {
  satisfiedPlannedName, isToday = true,
}: { satisfiedPlannedName?: string | null; isToday?: boolean } = {}): string {
  const label = ACTIVITY_LABELS[activity.type];
  const when = isToday ? "today's" : "that day's";
  if (satisfiedPlannedName) {
    return `${label} logged — counts as ${when} cardio, so ${satisfiedPlannedName} is done. No need to do both.`;
  }
  if (ACTIVITY_CATEGORY[activity.type] === 'cardio' && activity.durationMin >= CARDIO_CREDIT_MIN_MINUTES) {
    return `${label} logged — counts as ${when} cardio.`;
  }
  if (activity.durationMin >= TRAINING_DAY_MIN_MINUTES) {
    return `${label} logged — counts as a training day.`;
  }
  return `${label} logged.`;
}

function describeActivity(activity: ActivityLog): string {
  const parts = [`${ACTIVITY_LABELS[activity.type]} ${activity.durationMin} min`];
  if (activity.distanceKm) parts.push(`${activity.distanceKm} km`);
  if (activity.intensity) parts.push(activity.intensity);
  return parts.join(', ');
}

/**
 * The per-user coach context for recent off-plan exercise, or null when
 * there is none. Goes in the uncached block only. The instruction is the
 * point: adapt around what they did instead of asking for the planned
 * session on top of it.
 */
export function formatOffPlanForCoach({ activities, plannedSessions, today, days = 7 }: {
  activities: ActivityLog[];
  plannedSessions: PlannedSession[];
  today: string;
  days?: number;
}): string | null {
  const since = shiftDate(today, -(days - 1));
  const plannedByDay = new Map<string, PlannedSession[]>();
  for (const session of plannedSessions) {
    const day = session.date.slice(0, 10);
    plannedByDay.set(day, [...(plannedByDay.get(day) ?? []), session]);
  }
  const recent = dedupeActivityLogs(activities)
    .filter((a) => a.date >= since && a.date <= today
      && isOffPlanActivity(a, plannedByDay.get(a.date) ?? []))
    .slice(-6);
  if (recent.length === 0) return null;

  const lines = recent.map((a) => {
    const planned = (plannedByDay.get(a.date) ?? [])
      .map((s) => `${s.name}${s.completed ? ' (done)' : ''}`)
      .join(', ');
    return `- ${a.date}: ${describeActivity(a)}${planned ? ` — planned that day: ${planned}` : ' — nothing planned that day'}`;
  });
  return [
    'Recent exercise outside the plan (logged by the user or synced from Apple Health):',
    ...lines,
    'Treat this as real training that counts. Acknowledge it warmly and adapt around it: '
    + 'if it replaced a planned cardio session, that session is done — never ask them to also do the planned one or double up to catch up. '
    + 'If it was long or hard, ease the next session or move it; if it was easy, keep the plan as is. '
    + 'No guilt, no making up for it. Use plain language for effort (easy, moderate, hard), not zone numbers.',
  ].join('\n');
}

/** Analytics properties for activity_logged. Type/source/flag only — never duration or distance. */
export function activityAnalyticsProps(activity: ActivityLog, offPlan: boolean) {
  return { type: activity.type, source: activity.source, off_plan: offPlan };
}
