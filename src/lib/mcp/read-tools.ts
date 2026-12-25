import {
  calculateBMR, calculateEnergyBalance, calculateHabitStats, calculateMacroTargets, calculateTDEE,
  meetsHabitGoal, plannedPace, readStoredPlan, resolveCurrentWeight, resolveLatestBodyFat, roundTo, shiftDate,
  weeklyRate, HABIT_HISTORY_DAYS, HABIT_MAX_DAYS, MIN_LOGGED_SHARE_OF_BMR,
} from '@fittrack/core';
import type { HabitId, HabitStats, UserProfile, WorkoutExercise } from '@fittrack/core';
import { ToolError, type ReadTool } from '@/lib/mcp/json-rpc';
import { prisma } from '@/lib/prisma';
import { parseExercises } from '@/lib/utils';

// The tools of the read-only MCP server. Numbers come from the same shared code
// as the app's screens, so an AI client and the app can't disagree.
//
// Every query lists its columns. That keeps out what a client has no use for:
// name, email, cycle data, free-text notes, photos and the Apple Health key.

export interface ReadContext {
  userId: string;
  timezone: string;
}

// Dates are stored as the user's local YYYY-MM-DD, but the server runs in UTC.
export function localToday(timezone: string, now = new Date()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const round = (value: number | null, decimals = 0) => (value === null ? null : roundTo(value, decimals));

// From `daysBack` days ago through today. "Before tomorrow" rather than "up to
// today" so a date stored with a time on the end still matches.
const since = (today: string, daysBack: number) => ({ gte: shiftDate(today, -daysBack), lt: shiftDate(today, 1) });

const NO_PROFILE = 'This person has not finished setting up their FitTrack plan yet.';

async function loadProfile(userId: string): Promise<UserProfile | undefined> {
  const row = await prisma.fitnessProfile.findUnique({
    where: { userId },
    select: {
      age: true, gender: true, heightCm: true, currentWeightLbs: true, targetWeightLbs: true, activityLevel: true,
      goal: true, experienceLevel: true, preferredSplit: true, stepTarget: true, nutritionTargetOverride: true,
      aiCoachGoal: true, trainingDays: true, sessionLengthMin: true,
    },
  });
  // Not toCalcUserProfile(): it drops nutritionTargetOverride, which would
  // report formula targets to anyone whose coach or pace set their own.
  return row ? (row as unknown as UserProfile) : undefined;
}

const loadWeights = (userId: string, where: { gte?: string; lt: string }, take: number) =>
  prisma.weightEntry.findMany({
    where: { userId, date: where },
    orderBy: { date: 'desc' },
    take,
    select: { date: true, weightLbs: true, bodyFatPercent: true },
  });

const loadFood = (userId: string, today: string, daysBack: number) =>
  prisma.foodLogEntry.findMany({
    where: { userId, date: since(today, daysBack) },
    select: { date: true, calories: true, protein: true, carbs: true, fat: true },
  });

async function loadActivity(userId: string, today: string, daysBack: number) {
  const rows = await prisma.dailyActivity.findMany({
    where: { userId, date: since(today, daysBack) },
    select: { date: true, steps: true, activeCalories: true, sleepHours: true, source: true },
  });
  const activities = rows.map((row) => ({
    ...row, sleepHours: row.sleepHours ?? undefined, source: row.source === 'healthkit' ? 'healthkit' as const : 'manual' as const,
  }));
  // Only the phone knows when it last synced Apple Health. A sync always covers
  // its own day, so the newest synced day is the one that may be part-way
  // through, and the shared code leaves it out.
  const healthSyncedOn = activities
    .filter((a) => a.source === 'healthkit')
    .reduce<string | null>((latest, a) => (latest === null || a.date > latest ? a.date : latest), null)?.slice(0, 10) ?? null;
  return { activities, healthSyncedOn };
}

const profileAndPlan: ReadTool<ReadContext> = {
  name: 'get_profile_and_plan',
  title: 'Plan and targets',
  description:
    'The current goal, planned pace, daily calorie/macro/step targets, training split, and current versus target weight. ' +
    'Call this first for context.',
  args: {},
  async run({ userId, timezone }) {
    const today = localToday(timezone);
    const [profile, weights] = await Promise.all([
      loadProfile(userId),
      loadWeights(userId, { lt: shiftDate(today, 1) }, 30),
    ]);
    if (!profile) throw new ToolError(NO_PROFILE);
    const plan = readStoredPlan(profile);
    return {
      today,
      timezone,
      goal: profile.goal,
      coachGoal: profile.goal === 'ai_coach' ? profile.aiCoachGoal ?? null : null,
      currentWeightLbs: round(resolveCurrentWeight(weights, profile.currentWeightLbs), 1),
      targetWeightLbs: profile.targetWeightLbs,
      // Unsigned; the goal gives the direction.
      plannedPaceLbsPerWeek: plannedPace(profile),
      recentTrendLbsPerWeek: round(weeklyRate(weights), 2),
      dailyTargets: { ...calculateMacroTargets(profile), steps: profile.stepTarget ?? null },
      targetsSource: plan ? 'custom' : 'formula',
      targetsSetOn: plan?.setAt ?? null,
      estimatedMaintenanceCalories: calculateTDEE(profile),
      training: {
        split: profile.preferredSplit,
        experienceLevel: profile.experienceLevel,
        activityLevel: profile.activityLevel,
        sessionLengthMinutes: profile.sessionLengthMin ?? null,
      },
    };
  },
};

const weightTrend: ReadTool<ReadContext> = {
  name: 'get_weight_trend',
  title: 'Weight trend',
  description:
    'Weigh-ins over a range, oldest first, with the overall change and latest body fat. weeklyRateLbs is the recent pace ' +
    '(negative = losing) from the last 8 weigh-ins, or null when they span less than a week.',
  args: { days: { description: 'Days to look back, including today.', default: 30, max: 365 } },
  async run({ userId, timezone }, { days }) {
    const today = localToday(timezone);
    const entries = (await loadWeights(userId, since(today, days - 1), days)).reverse();
    const first = entries[0];
    const latest = entries[entries.length - 1];
    return {
      today,
      days,
      latestWeightLbs: latest?.weightLbs ?? null,
      changeLbs: entries.length > 1 ? roundTo(latest.weightLbs - first.weightLbs, 1) : null,
      weeklyRateLbs: round(weeklyRate(entries), 2),
      latestBodyFatPercent: resolveLatestBodyFat(entries),
      entries,
    };
  },
};

type FoodRow = { date: string; calories: number; protein: number; carbs: number; fat: number };

function sumFood(rows: FoodRow[]) {
  const sum = (key: 'calories' | 'protein' | 'carbs' | 'fat') => Math.round(rows.reduce((total, row) => total + (Number(row[key]) || 0), 0));
  return { calories: sum('calories'), protein: sum('protein'), carbs: sum('carbs'), fat: sum('fat') };
}

const nutritionSummary: ReadTool<ReadContext> = {
  name: 'get_nutrition_summary',
  title: 'Nutrition summary',
  description:
    "Calories and macros (g) per day against the current targets. Covers full days ending yesterday; today's food so far is " +
    'separate. Averages and goal counts use only days with status "counted": "incomplete" days look half-logged and ' +
    '"unlogged" days have no food. Past days are compared with today\'s targets, which may have been different then.',
  args: { days: { description: 'Full days to look back, not including today.', default: 7, max: 90 } },
  async run({ userId, timezone }, { days }) {
    const today = localToday(timezone);
    const [profile, rows] = await Promise.all([loadProfile(userId), loadFood(userId, today, days)]);
    const byDate = new Map<string, FoodRow[]>();
    for (const row of rows) {
      const date = row.date.slice(0, 10);
      byDate.set(date, [...(byDate.get(date) ?? []), row]);
    }

    const targets = profile ? calculateMacroTargets(profile) : null;
    const minimum = profile ? calculateBMR(profile) * MIN_LOGGED_SHARE_OF_BMR : 0;
    const daily = Array.from({ length: days }, (_, i) => {
      const date = shiftDate(today, i - days);
      const total = sumFood(byDate.get(date) ?? []);
      const status = total.calories <= 0 ? 'unlogged' : total.calories < minimum ? 'incomplete' : 'counted';
      return { date, status, ...total };
    });
    const counted = daily.filter((d) => d.status === 'counted');
    const average = (key: 'calories' | 'protein' | 'carbs' | 'fat') =>
      counted.length ? Math.round(counted.reduce((sum, d) => sum + d[key], 0) / counted.length) : null;

    return {
      today,
      days,
      targets,
      countedDays: counted.length,
      averages: { calories: average('calories'), protein: average('protein'), carbs: average('carbs'), fat: average('fat') },
      // Within 10% of the calorie target, as on the app's Diet page.
      daysOnCalorieTarget: targets ? counted.filter((d) => meetsHabitGoal('diet', d.calories, targets.calories)).length : null,
      daysProteinTargetMet: targets && targets.protein > 0 ? counted.filter((d) => d.protein >= targets.protein).length : null,
      daily,
      todaySoFar: sumFood(byDate.get(today) ?? []),
    };
  },
};

function summarizeExercise(exercise: WorkoutExercise) {
  const done = (Array.isArray(exercise?.sets) ? exercise.sets : [])
    .filter((set) => set?.completed)
    .map((set) => ({ weightLbs: Number(set.actualWeight ?? set.targetWeight) || 0, reps: Number(set.actualReps ?? set.targetReps) || 0 }));
  return {
    name: exercise?.exerciseName ?? 'Unknown',
    completedSets: done.length,
    topSet: done.length
      ? done.reduce((best, set) => (set.weightLbs > best.weightLbs || (set.weightLbs === best.weightLbs && set.reps > best.reps) ? set : best))
      : null,
    volumeLbs: Math.round(done.reduce((sum, set) => sum + set.weightLbs * set.reps, 0)),
  };
}

const workouts: ReadTool<ReadContext> = {
  name: 'get_workouts',
  title: 'Recent workouts',
  description:
    'Finished workouts, newest first, with completed sets, heaviest set and volume (weight x reps) per exercise. ' +
    'finishedCount covers the whole range even when the list is cut short by limit. ' +
    'unfinishedCount is workouts planned before today and never finished.',
  args: {
    days: { description: 'Days to look back, including today.', default: 30, max: 365 },
    limit: { description: 'Most workouts to return.', default: 10, max: 50 },
  },
  async run({ userId, timezone }, { days, limit }) {
    const today = localToday(timezone);
    const range = since(today, days - 1);
    const [sessions, finishedCount, unfinishedCount] = await Promise.all([
      prisma.workoutSession.findMany({
        where: { userId, completed: true, date: range },
        orderBy: { date: 'desc' },
        take: limit,
        select: { date: true, name: true, splitDay: true, duration: true, isDeload: true, rating: true, exercises: true },
      }),
      prisma.workoutSession.count({ where: { userId, completed: true, date: range } }),
      prisma.workoutSession.count({ where: { userId, completed: false, date: { ...range, lt: today } } }),
    ]);
    return {
      today,
      days,
      finishedCount,
      unfinishedCount,
      workouts: sessions.map((s) => {
        const exercises = (parseExercises(s.exercises) as WorkoutExercise[]).map(summarizeExercise);
        return {
          date: s.date,
          name: s.name,
          splitDay: s.splitDay,
          durationMinutes: s.duration,
          effortOutOf10: s.rating,
          isDeload: s.isDeload,
          volumeLbs: exercises.reduce((sum, e) => sum + e.volumeLbs, 0),
          exercises,
        };
      }),
    };
  },
};

function describeHabit(stats: HabitStats, decimals: number) {
  return {
    target: stats.target,
    average: round(stats.average, decimals),
    countedDays: stats.countedDays,
    daysGoalMet: stats.goalDays,
    currentStreakDays: stats.currentStreak,
    previousAverage: round(stats.previousAverage, decimals),
    change: round(stats.change, decimals),
    best: stats.best ? { date: stats.best.date, value: round(stats.best.value, decimals) } : null,
    daily: stats.days.map((d) => ({ date: d.date, status: d.status, value: round(d.value, decimals), metGoal: d.metGoal })),
  };
}

const habits: ReadTool<ReadContext> = {
  name: 'get_habits',
  title: 'Habits',
  description:
    'Steps, sleep hours, and calorie adherence (within 10% of target): average, days the goal was met, current streak, and ' +
    'change from the period before. Only days with status "counted" are in the numbers; "partial" is an unfinished day and ' +
    '"missing" has no data. Steps and calories end yesterday; sleep is dated by the day of waking up.',
  args: { days: { description: 'Days to cover.', default: 7, max: HABIT_MAX_DAYS } },
  async run({ userId, timezone }, { days }) {
    const today = localToday(timezone);
    const [profile, { activities, healthSyncedOn }, foodLogs] = await Promise.all([
      loadProfile(userId),
      loadActivity(userId, today, HABIT_HISTORY_DAYS),
      loadFood(userId, today, HABIT_HISTORY_DAYS),
    ]);
    const stats = (habit: HabitId) =>
      calculateHabitStats({ habit, profile, activities, foodLogs, today, days, healthSyncedOn });
    return {
      today,
      days,
      steps: describeHabit(stats('steps'), 0),
      sleepHours: describeHabit(stats('sleep'), 1),
      calorieAdherence: describeHabit(stats('diet'), 0),
    };
  },
};

const deficitSummary: ReadTool<ReadContext> = {
  name: 'get_deficit_summary',
  title: 'Calorie deficit',
  description:
    'Calories burned minus calories eaten, per day and in total, against the planned deficit. Positive = deficit, ' +
    'negative = surplus. Covers full days ending yesterday, and only fully logged days count. Burn is "measured" (resting + ' +
    'Apple Health active calories) or "estimated" from activity level. impliedWeeklyChangeLbs is what these days work out to, ' +
    'not measured weight change; use get_weight_trend for that.',
  args: { days: { description: 'Full days to look back, not including today.', default: 7, max: 30 } },
  async run({ userId, timezone }, { days }) {
    const today = localToday(timezone);
    const [profile, { activities, healthSyncedOn }, foodLogs] = await Promise.all([
      loadProfile(userId),
      loadActivity(userId, today, days),
      loadFood(userId, today, days),
    ]);
    const balance = profile && calculateEnergyBalance({ profile, foodLogs, activities, today, days, healthSyncedOn });
    if (!balance) throw new ToolError(NO_PROFILE);
    return {
      today,
      days,
      countedDays: balance.countedDays,
      daysWithEstimatedBurn: balance.estimatedDays,
      averageDailyDeficit: balance.averageDeficit,
      plannedDailyDeficit: balance.goalDeficit,
      totalDeficit: balance.totalDeficit,
      plannedTotalForCountedDays: balance.goalTotal,
      percentOfPlan: balance.goalProgress === null ? null : Math.round(balance.goalProgress * 100),
      impliedWeeklyChangeLbs: round(balance.weeklyLbs, 2),
      plannedWeeklyChangeLbs: balance.plannedWeeklyLbs,
      daily: balance.days.map(({ date, status, consumed, burn, burnSource, deficit }) => ({ date, status, consumed, burn, burnSource, deficit })),
    };
  },
};

export const READ_TOOLS: ReadTool<ReadContext>[] = [
  profileAndPlan, weightTrend, nutritionSummary, workouts, habits, deficitSummary,
];
