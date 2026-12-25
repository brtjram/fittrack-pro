import type { UserProfile, DailyActivity } from '../types';
import { calculateBMR, calculateMacroTargets } from './macro-calculator';
import { shiftDate, MIN_LOGGED_SHARE_OF_BMR } from './energy-balance';

export type HabitId = 'steps' | 'sleep' | 'diet';

export const DEFAULT_STEP_TARGET = 10000;
// No per-user sleep goal exists yet (unlike stepTarget), so this mirrors the
// generic 7-9hr adult recommendation most recovery guidance anchors to.
export const DEFAULT_SLEEP_TARGET_HOURS = 8;
// Diet counts as on target within this share of the calorie goal, either side.
const DIET_BAND = 0.1;

export const HABIT_MAX_DAYS = 30;
// Enough for the longest range plus the period before it.
export const HABIT_HISTORY_DAYS = HABIT_MAX_DAYS * 2;
// Both periods need this share of their days before they're compared
// (3 of 7, 6 of 14, 12 of 30).
const MIN_SHARE_FOR_TREND = 0.4;

// Only 'counted' days contribute to any number. 'partial' has a value that
// isn't a whole day's: food that looks half-logged, or steps from a sync
// part-way through the day.
export type HabitDayStatus = 'counted' | 'partial' | 'missing';

export interface HabitDay {
  date: string;
  status: HabitDayStatus;
  value: number | null; // null only when missing
  metGoal: boolean;
}

export interface HabitStats {
  target: number | null;
  days: HabitDay[]; // oldest first
  countedDays: number;
  average: number | null;
  // Highest day for steps and sleep; closest to the target for diet.
  best: HabitDay | null;
  goalDays: number | null; // null without a target
  // Goal days in a row up to the last day shown, looking back past the selected
  // range (at most HABIT_HISTORY_DAYS). A day without data ends it. Null when
  // the last day itself has no full data, because then it isn't known.
  currentStreak: number | null;
  previousAverage: number | null;
  previousCountedDays: number;
  // average - previousAverage; null when either period has too few days.
  change: number | null;
}

export function habitTarget(habit: HabitId, profile: UserProfile | undefined): number | null {
  if (habit === 'sleep') return DEFAULT_SLEEP_TARGET_HOURS;
  if (habit === 'steps') return profile?.stepTarget ?? DEFAULT_STEP_TARGET;
  const calories = profile ? calculateMacroTargets(profile).calories : 0;
  return calories > 0 ? calories : null;
}

export function meetsHabitGoal(habit: HabitId, value: number, target: number): boolean {
  if (!(value > 0)) return false;
  return habit === 'diet' ? Math.abs(value - target) <= target * DIET_BAND : value >= target;
}

const mean = (days: HabitDay[]) =>
  days.length ? days.reduce((sum, d) => sum + (d.value ?? 0), 0) / days.length : null;

// Covers `days` full days. Steps and food for today aren't final, so those end
// yesterday; sleep belongs to the day you wake up, so it ends today once last
// night has been recorded.
export function calculateHabitStats({ habit, profile, activities, foodLogs, today, days, healthSyncedOn }: {
  habit: HabitId;
  profile: UserProfile | undefined;
  activities: Pick<DailyActivity, 'date' | 'steps' | 'sleepHours' | 'source'>[];
  foodLogs: { date: string; calories: number }[];
  today: string;
  days: number; // up to HABIT_MAX_DAYS
  // Local date of the last Apple Health sync, if known: that day's steps were
  // read part-way through.
  healthSyncedOn?: string | null;
}): HabitStats {
  const target = habitTarget(habit, profile);
  const values = new Map<string, number>();
  const partial = new Set<string>();

  if (habit === 'diet') {
    for (const { date, calories } of foodLogs) {
      const key = date.slice(0, 10);
      values.set(key, (values.get(key) ?? 0) + (Number(calories) || 0));
    }
    const minimum = profile ? calculateBMR(profile) * MIN_LOGGED_SHARE_OF_BMR : 0;
    for (const [date, calories] of values) {
      values.set(date, Math.round(calories));
      if (calories < minimum) partial.add(date);
    }
  } else {
    for (const activity of activities) {
      const key = activity.date.slice(0, 10);
      values.set(key, Number(habit === 'steps' ? activity.steps : activity.sleepHours) || 0);
      if (habit === 'steps' && activity.source === 'healthkit' && healthSyncedOn && key >= healthSyncedOn) partial.add(key);
    }
  }

  const end = habit === 'sleep' && (values.get(today) ?? 0) > 0 ? today : shiftDate(today, -1);
  const history = Array.from({ length: HABIT_HISTORY_DAYS }, (_, i): HabitDay => {
    const date = shiftDate(end, i + 1 - HABIT_HISTORY_DAYS);
    const value = values.get(date) ?? 0;
    // 0 is how a missing reading is stored, not a day of no steps or sleep.
    if (!(value > 0)) return { date, status: 'missing', value: null, metGoal: false };
    if (partial.has(date)) return { date, status: 'partial', value, metGoal: false };
    return { date, status: 'counted', value, metGoal: target !== null && meetsHabitGoal(habit, value, target) };
  });

  const current = history.slice(-days);
  const counted = current.filter((d) => d.status === 'counted');
  const previous = history.slice(-days * 2, -days).filter((d) => d.status === 'counted');
  const average = mean(counted);
  const previousAverage = mean(previous);
  const enough = Math.min(counted.length, previous.length) >= Math.ceil(days * MIN_SHARE_FOR_TREND);

  // Higher is better, except diet, where closer to the target is. Ties go to
  // the most recent day.
  const score = (d: HabitDay) => (habit === 'diet' ? -Math.abs((d.value ?? 0) - (target ?? 0)) : d.value ?? 0);
  const best = counted.length && (habit !== 'diet' || target !== null)
    ? counted.reduce((a, b) => (score(b) >= score(a) ? b : a))
    : null;

  const goalRun = [...history].reverse().findIndex((d) => !d.metGoal);
  const streak = goalRun === -1 ? history.length : goalRun;
  return {
    target,
    days: current,
    countedDays: counted.length,
    average,
    best,
    goalDays: target !== null ? counted.filter((d) => d.metGoal).length : null,
    currentStreak: target !== null && history[history.length - 1].status === 'counted' ? streak : null,
    previousAverage,
    previousCountedDays: previous.length,
    change: enough && average !== null && previousAverage !== null ? average - previousAverage : null,
  };
}
