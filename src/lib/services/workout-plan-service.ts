import { prisma } from '@/lib/prisma';
import { generateNextWorkout, type CoachingNotes } from '@/lib/algorithms/workout-generator';
import {
  addDays, hasProgress, isCardio, isMarathonGoal, marathonWeekLayout, planCardio, planLiftingDays,
  recheckReplacement, resolveTrainingOffsets, scheduleWindow,
  type CardioSessionInput, type ScheduleOptions, type SessionRef,
} from '@/lib/algorithms/schedule-plan';
import { getWorkoutPlan } from '@/lib/data/workout-templates';
import { localToday } from '@/lib/mcp/read-tools';
import { parseExercises, generateId, getWeekNumber, parseDateOnly, toDateString } from '@/lib/utils';
import { toCalcUserProfile, type FitnessProfileRow } from './fitness-profile-adapter';
import type { Prisma } from '@/generated/prisma/client';
import type { WorkoutSession } from '@/types';

export type { CardioSessionInput };

// Training day offsets from Sunday for each split (0=Sun, 1=Mon, …, 6=Sat).
// Training itself still runs Mon–Sat (Sunday stays the rest day) — only the
// week *boundary* changed from Mon–Sun to Sun–Sat, so "this week" on a Sunday
// means the week starting today, not the tail end of the week that just ended.
const SPLIT_DAY_OFFSETS: Record<string, number[]> = {
  ppl:         [1, 2, 3, 4, 5, 6],   // Mon–Sat
  upper_lower: [1, 2, 4, 5],          // Mon, Tue, Thu, Fri
  full_body:   [1, 3, 5],             // Mon, Wed, Fri
  bro_split:   [1, 2, 3, 4, 5],       // Mon–Fri
};

/** The weekday offsets (0=Sun..6=Sat) a given split trains on, for callers that need to find free days to add cardio around it. */
export function getSplitOffsets(split: string): number[] {
  return SPLIT_DAY_OFFSETS[split] ?? [1, 3, 5];
}

/**
 * The days this user actually trains: the weekdays they picked (onboarding
 * or Split & schedule), exactly — a 2-day user gets 2 sessions a week, not
 * the split's fixed 3. Split offsets are only the fallback for profiles
 * with no picked days.
 */
export function getTrainingOffsets(profileRow: { trainingDays?: string | null; preferredSplit: string }): number[] {
  return resolveTrainingOffsets(profileRow.trainingDays, getSplitOffsets(profileRow.preferredSplit));
}

/**
 * The user's current date. The only timezone we store is the one saved with a
 * read-only MCP token, so anyone without a token gets the server's date.
 */
export async function getUserToday(userId: string): Promise<string> {
  try {
    const token = await prisma.mcpReadToken.findUnique({ where: { userId }, select: { timezone: true } });
    if (token) return localToday(token.timezone);
  } catch (err) {
    console.error('[workout-plan] could not read the timezone, using the server date:', err);
  }
  return toDateString();
}

// "Before the day after" rather than "up to" so a date stored with a time on
// the end still matches.
const sessionsBetween = (userId: string, start: string, end: string) =>
  prisma.workoutSession.findMany({
    where: { userId, date: { gte: start, lt: addDays(end, 1) } },
    orderBy: { date: 'asc' },
  });

type SessionRow = Awaited<ReturnType<typeof sessionsBetween>>[number];

/**
 * All or nothing, so a failure can't leave the old plan deleted with no new one.
 * Sessions started since they were read are not deleted; they come back as
 * `survivors`, and the rows that would have doubled up on them aren't created.
 */
async function saveSchedule(
  userId: string,
  replaceIds: string[],
  rows: Prisma.WorkoutSessionUncheckedCreateInput[],
): Promise<{ created: SessionRow[]; survivors: SessionRow[] }> {
  if (replaceIds.length === 0) {
    const creates = rows.map((data) => prisma.workoutSession.create({ data }));
    return { created: creates.length > 0 ? await prisma.$transaction(creates) : [], survivors: [] };
  }
  return prisma.$transaction(async (tx) => {
    // SQLite transactions are serializable: a set saved between this read and
    // the delete fails the transaction instead of being lost.
    const current = await tx.workoutSession.findMany({ where: { userId, id: { in: replaceIds } } });
    const { deleteIds, survivors, create } = recheckReplacement(current, rows);
    await tx.workoutSession.deleteMany({ where: { userId, id: { in: deleteIds }, completed: false } });
    const created: SessionRow[] = [];
    for (const data of create) created.push(await tx.workoutSession.create({ data }));
    return { created, survivors };
  }, { timeout: 15_000 }); // One round trip per row; the default is 5 seconds.
}

/**
 * Generates and saves WorkoutSession rows for the profile's preferredSplit, and
 * reports exactly what changed. By default it only fills the current week's
 * empty training days. With replaceIncomplete, sessions from today on that
 * haven't been started are replaced; completed, started and past ones never are.
 * One started while the plan was being made is kept too. The days after it still
 * follow the split day planned for that date, not the one it holds.
 */
export async function scheduleWorkouts(
  userId: string,
  profileRow: FitnessProfileRow & { coachingNotes: string | null },
  { replaceIncomplete = false, weeks = 1, today = toDateString() }: ScheduleOptions = {},
) {
  const split = profileRow.preferredSplit;
  if (!getWorkoutPlan(split)) {
    throw new Error(`Unknown split: ${split}`);
  }

  const { start, end } = scheduleWindow(today, weeks);
  const existing = await sessionsBetween(userId, start, end);

  // History first: the lighter-week gate and marathon run lengths both
  // depend on what the user has actually completed. The take is generous
  // because planned-but-unstarted sessions in the window sit in the same
  // list; replaceable ones are excluded from the counts below.
  const rawRecent = await prisma.workoutSession.findMany({
    // Sessions planned beyond this window aren't history.
    where: { userId, date: { lt: addDays(end, 1) } },
    orderBy: { date: 'desc' },
    take: 60,
  });
  const completedHistory = rawRecent.filter((s) => s.completed && s.date.slice(0, 10) <= today);
  const completedSessionCount = completedHistory.length;
  const completedRuns = completedHistory.filter((s) => isCardio(s)).length;

  // Marathon (ai_coach + a stated marathon goal) splits the picked training
  // days between strength and running; everyone else lifts on all of them.
  const trainingOffsets = getTrainingOffsets(profileRow);
  const marathon = isMarathonGoal(profileRow.goal, profileRow.aiCoachGoal)
    ? marathonWeekLayout(trainingOffsets, profileRow.experienceLevel, completedRuns)
    : null;
  const { dates, replaceable, kept } = planLiftingDays({
    today, weeks, offsets: marathon ? marathon.liftingOffsets : trainingOffsets, existing, replaceIncomplete,
  });

  const userProfile = toCalcUserProfile(profileRow);

  let coachingNotes: CoachingNotes | undefined;
  if (profileRow.coachingNotes) {
    try { coachingNotes = JSON.parse(profileRow.coachingNotes); } catch { /* ignore */ }
  }

  // Lighter-week cadence counts training weeks actually done, plus weeks
  // already planned in this window projected as done — so a lighter week
  // is scheduled into the plan and then slides with it if the plan shifts
  // (flu, travel). Missed unstarted sessions are never projected: a week
  // that didn't happen doesn't consume the lighter week.
  let deloadHistory = [
    ...completedHistory.map((s) => ({
      date: s.date, completed: true, isDeload: s.isDeload, splitDay: s.splitDay,
    })),
    ...kept
      .filter((s) => !s.completed && !isCardio(s)
        && (hasProgress(s) || s.date.slice(0, 10) >= today))
      .map((s) => ({ date: s.date, completed: true, isDeload: s.isDeload, splitDay: s.splitDay })),
  ];

  const replaceableIds = new Set(replaceable.map((s) => s.id));
  let runningSessions = rawRecent
    // Cardio has no split day, so it would restart the rotation at day one.
    .filter((s) => !replaceIncomplete || (!replaceableIds.has(s.id) && !isCardio(s)))
    .map((s) => ({
      ...s,
      // A lift already under way today counts as done when picking what follows it.
      completed: s.completed || (replaceIncomplete && s.date >= today && hasProgress(s)),
      exercises: parseExercises(s.exercises),
    })) as unknown as WorkoutSession[];

  const unchanged: typeof existing = [];
  const toCreate: WorkoutSession[] = [];
  for (const date of dates) {
    // Always the session's own date: it decides the week number and where
    // the session sits in the lighter-week cadence. Defaulting to real
    // today mislabels sessions when scheduling on a Sunday (Mon–Sat belong
    // to the next ISO week) or filling a second week.
    const generated = generateNextWorkout(userProfile, runningSessions, coachingNotes, date, {
      completedSessionCount, deloadHistory,
    });
    generated.date = date;
    deloadHistory = [...deloadHistory, {
      date, completed: true, isDeload: generated.isDeload, splitDay: generated.splitDay,
    }];

    // Marked completed for chaining only: generateNextWorkout reads the last
    // completed session to pick the next split day. When replacing, exercises are
    // left out so loads come from real history; otherwise a deload or an
    // intensity change would be applied again on top of itself each week.
    runningSessions = [
      { ...generated, completed: true, ...(replaceIncomplete && { exercises: [] }) },
      ...runningSessions,
    ];

    const same = replaceable.find((s) =>
      s.date === date && s.name === generated.name && s.exercises === JSON.stringify(generated.exercises));
    if (same) unchanged.push(same);
    else toCreate.push(generated);
  }

  const replaced = replaceable.filter((s) => !unchanged.includes(s));
  const createdRows: Prisma.WorkoutSessionUncheckedCreateInput[] = toCreate.map((s) => ({
    userId,
    sessionId: s.sessionId,
    date: s.date,
    name: s.name,
    splitDay: s.splitDay,
    exercises: JSON.stringify(s.exercises),
    completed: false,
    weekNumber: s.weekNumber,
    isDeload: s.isDeload,
    notes: s.notes,
  }));

  // Marathon runs ride along in the same save, so a week is never half
  // lifting and half runs. planCardio gives them the same rules as coach
  // cardio: an identical planned run is left alone, a changed one replaces
  // the unstarted run that day, a started/finished one is never touched.
  // In fill-gaps mode a run only lands on a completely free day.
  let runReplace: typeof existing = [];
  let runUnchanged: typeof existing = [];
  if (marathon) {
    const requests = Array.from({ length: weeks }, (_, week) =>
      marathon.runs.map((run) => ({ ...run, dayOffset: run.dayOffset + week * 7 }))).flat();
    const planned = planCardio({
      today, weeks, requests, existing, onlyFreeDays: !replaceIncomplete,
    });
    runReplace = planned.replace;
    runUnchanged = planned.unchanged;
    for (const { date, input } of planned.create) {
      createdRows.push({
        userId,
        sessionId: generateId(),
        date,
        name: input.name,
        splitDay: 'cardio',
        exercises: '[]',
        duration: input.durationMinutes,
        completed: false,
        weekNumber: getWeekNumber(parseDateOnly(date)),
        isDeload: false,
        notes: input.notes,
      });
    }
  }

  const allReplaced = [...replaced, ...runReplace];
  const { created, survivors } = await saveSchedule(userId, allReplaced.map((s) => s.id), createdRows);
  const survivorIds = new Set(survivors.map((s) => s.id));
  const replacedIds = new Set(allReplaced.map((s) => s.id));

  return {
    created,
    replaced: allReplaced.filter((s) => !survivorIds.has(s.id)),
    unchanged: [...unchanged, ...runUnchanged],
    // Runs replaced or left unchanged are reported there, not also as kept.
    kept: [...kept.filter((s) => !replacedIds.has(s.id) && !runUnchanged.includes(s)), ...survivors],
  };
}

/**
 * scheduleWorkouts() for callers that only want the resulting sessions, sorted
 * by date, with exercises parsed to objects.
 */
export async function scheduleUpcomingWeek(
  userId: string,
  profileRow: FitnessProfileRow & { coachingNotes: string | null },
  options: ScheduleOptions = {},
) {
  const { created, unchanged, kept } = await scheduleWorkouts(userId, profileRow, options);
  return [...kept, ...unchanged, ...created]
    .map((s) => ({ ...s, exercises: parseExercises(s.exercises) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Adds standalone cardio/movement sessions on top of the split (e.g. extra
 * easy cardio the AI coach decides a goal needs). See planCardio() for
 * the rules. No new exercise-type machinery needed: these are just
 * WorkoutSession rows with no strength exercises, so they show up in
 * history/dashboard like any other logged session.
 */
export async function scheduleCardioSessions(
  userId: string,
  requests: CardioSessionInput[],
  { weeks = 1, today = toDateString(), onlyFreeDays = false }: Pick<ScheduleOptions, 'weeks' | 'today'> & { onlyFreeDays?: boolean } = {},
) {
  const { start, end } = scheduleWindow(today, weeks);
  const existing = requests.length > 0 ? await sessionsBetween(userId, start, end) : [];
  const { create, replace, skipped } = planCardio({ today, weeks, requests, existing, onlyFreeDays });

  const saved = await saveSchedule(userId, replace.map((s) => s.id), create.map(({ date, input }) => ({
    userId,
    sessionId: generateId(),
    date,
    name: input.name,
    splitDay: 'cardio',
    exercises: '[]',
    duration: input.durationMinutes,
    completed: false,
    weekNumber: getWeekNumber(parseDateOnly(date)),
    isDeload: false,
    notes: input.notes,
  })));

  const created: SessionRef[] = saved.created.map(({ date, name }) => ({ date, name }));
  const survivorIds = new Set(saved.survivors.map((s) => s.id));
  return { created, replaced: replace.filter((s) => !survivorIds.has(s.id)), survivors: saved.survivors, skipped };
}
