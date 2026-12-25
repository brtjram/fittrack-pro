import type { UserProfile, DailyActivity } from '../types';
import { calculateBMR, calculateTDEE, calculateMacroTargets } from './macro-calculator';
import { plannedPace, KCAL_PER_LB } from './adaptive-plan';

const DAY_MS = 86400000;

// A day logged below this share of resting burn is far more likely to be
// missing meals than to be a real day of eating.
export const MIN_LOGGED_SHARE_OF_BMR = 0.5;
// A weekly pace from one or two days is mostly noise.
const MIN_DAYS_FOR_PACE = 3;
// Targets this close to maintenance are maintenance.
const MIN_GOAL_KCAL = 50;

// Only 'counted' days have a deficit and contribute to totals.
export type EnergyDayStatus = 'counted' | 'incomplete' | 'unlogged';

export interface EnergyDay {
  date: string;
  status: EnergyDayStatus;
  consumed: number;
  burn: number;
  // 'measured' = resting burn + Apple Health active calories for that day.
  // 'estimated' = the profile's activity-level estimate (TDEE).
  burnSource: 'measured' | 'estimated';
  bmr: number;
  active: number | null;
  // burn - consumed. Positive = deficit, negative = surplus.
  deficit: number | null;
}

export interface EnergyBalance {
  days: EnergyDay[];
  countedDays: number;
  estimatedDays: number; // counted days whose burn is an estimate
  totalDeficit: number;
  averageDeficit: number | null;
  // Planned daily deficit; negative for a planned surplus, 0 for maintenance.
  goalDeficit: number;
  // Goal for the counted days only, so unlogged days are neither credit nor debt.
  goalTotal: number;
  goalProgress: number | null; // 1 = exactly on goal, negative = wrong direction
  weeklyLbs: number | null; // weight change implied by the average, signed
  plannedWeeklyLbs: number | null; // signed
}

// Works on YYYY-MM-DD directly, so DST can't skip or repeat a day.
export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(date.slice(0, 10)) + days * DAY_MS).toISOString().slice(0, 10);
}

export function plannedDailyDeficit(profile: UserProfile): number {
  const pace = plannedPace(profile);
  const deficit = pace !== null
    ? ((profile.goal === 'fat_loss' ? 1 : -1) * pace * KCAL_PER_LB) / 7
    : calculateTDEE(profile) - calculateMacroTargets(profile).calories;
  return Math.abs(deficit) < MIN_GOAL_KCAL ? 0 : Math.round(deficit);
}

// Covers the `days` full days before `today`. Today is left out: neither its
// food nor its active calories are final. Null if the profile can't give a
// resting burn.
export function calculateEnergyBalance({ profile, foodLogs, activities, today, days, healthSyncedOn }: {
  profile: UserProfile;
  foodLogs: { date: string; calories: number }[];
  activities: Pick<DailyActivity, 'date' | 'activeCalories' | 'source'>[];
  today: string;
  days: number;
  // Local date of the last Apple Health sync, if known. That day was synced
  // part-way through, so its active calories aren't a full day's.
  healthSyncedOn?: string | null;
}): EnergyBalance | null {
  const bmr = Math.round(calculateBMR(profile));
  const tdee = calculateTDEE(profile);
  if (!(bmr > 0) || !(tdee > 0)) return null;

  const eatenOn = new Map<string, number>();
  for (const { date, calories } of foodLogs) {
    const key = date.slice(0, 10);
    eatenOn.set(key, (eatenOn.get(key) ?? 0) + (Number(calories) || 0));
  }
  const activeOn = new Map<string, number>();
  for (const { date, activeCalories, source } of activities) {
    // 0 is how a missing reading is stored, and manual rows can hold a single
    // cardio session, so neither is a day's active burn.
    if (source !== 'healthkit' || !(activeCalories > 0)) continue;
    const key = date.slice(0, 10);
    if (healthSyncedOn && key >= healthSyncedOn) continue;
    activeOn.set(key, activeCalories);
  }

  const list = Array.from({ length: days }, (_, i): EnergyDay => {
    const date = shiftDate(today, i - days);
    const consumed = Math.round(eatenOn.get(date) ?? 0);
    const active = activeOn.get(date) ?? null;
    const burn = active !== null ? bmr + active : tdee;
    const status: EnergyDayStatus = consumed <= 0
      ? 'unlogged'
      : consumed < bmr * MIN_LOGGED_SHARE_OF_BMR ? 'incomplete' : 'counted';
    return {
      date, status, consumed, burn, bmr, active,
      burnSource: active !== null ? 'measured' : 'estimated',
      deficit: status === 'counted' ? burn - consumed : null,
    };
  });

  const counted = list.filter((d) => d.status === 'counted');
  const totalDeficit = counted.reduce((sum, d) => sum + (d.deficit ?? 0), 0);
  const average = counted.length ? totalDeficit / counted.length : null;
  const goalDeficit = plannedDailyDeficit(profile);
  const goalTotal = goalDeficit * counted.length;
  const pace = plannedPace(profile);
  return {
    days: list,
    countedDays: counted.length,
    estimatedDays: counted.filter((d) => d.burnSource === 'estimated').length,
    totalDeficit,
    averageDeficit: average !== null ? Math.round(average) : null,
    goalDeficit,
    goalTotal,
    goalProgress: goalTotal !== 0 ? totalDeficit / goalTotal : null,
    weeklyLbs: average !== null && counted.length >= MIN_DAYS_FOR_PACE ? (-average * 7) / KCAL_PER_LB : null,
    plannedWeeklyLbs: pace !== null ? (profile.goal === 'fat_loss' ? -pace : pace) : null,
  };
}
