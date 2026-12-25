import type { UserProfile, MacroTargets, WeightEntry } from '../types';
import { calculateBMR, calculateTDEE, calculateMacroTargets } from './macro-calculator';

const DAY_MS = 86400000;
export const KCAL_PER_LB = 3500;

// Trend window: long enough to smooth water weight, short enough that a recent
// stall isn't hidden by older progress.
const WINDOW_DAYS = 21;
const MIN_SPAN_DAYS = 14;
const MIN_WEIGH_INS = 4;
const MAX_AGE_DAYS = 7;

const TOO_FAST_LOSS = 2.2; // lb/week
const TOO_FAST_GAIN = 1.1;
const MIN_USEFUL_CUT = 50; // kcal

// Commonly used lower limits for unsupervised dieting. Resting burn is usually
// higher and wins; these only matter for smaller or older people.
const ABSOLUTE_FLOOR = { male: 1500, female: 1200 };

export interface StoredPlan extends MacroTargets {
  reason?: string;
  setAt?: string;
  // Planned lb/week. Unsigned; the goal gives the direction.
  pace?: number;
  // Running total of applied suggestions, plus what the last one was based on.
  adaptive?: { offset: number; date: string; previousCalories: number; weeklyRate: number };
}

export type AdaptiveStatus =
  | 'adjust' | 'on_track' | 'cooldown' | 'insufficient_data' | 'at_floor' | 'target_reached' | 'coached' | 'not_applicable';

export interface AdaptiveAdjustment {
  status: AdaptiveStatus;
  shouldAdjust: boolean;
  newCalories: number;
  adjustment: number;
  weeklyRate: number | null;
  reason: string;
}

export function readStoredPlan(profile: Pick<UserProfile, 'nutritionTargetOverride'>): StoredPlan | null {
  try {
    const plan = JSON.parse(profile.nutritionTargetOverride ?? 'null');
    if (typeof plan?.calories !== 'number') return null;
    // Plans saved before `pace` existed only have it in the reason text.
    const legacyPace = /Goal & pace: ([\d.]+) lb\/week/.exec(plan.reason ?? '');
    const pace = typeof plan.pace === 'number' ? plan.pace : legacyPace ? parseFloat(legacyPace[1]) : undefined;
    return { ...plan, pace };
  } catch {
    return null;
  }
}

function hasPace(goal: string): boolean {
  return goal === 'fat_loss' || goal === 'muscle_gain';
}

export function plannedPace(profile: UserProfile): number | null {
  return hasPace(profile.goal) ? readStoredPlan(profile)?.pace ?? null : null;
}

// Automatic cuts never go below this. A pace the user picks themselves can, and
// Goal & pace warns about it.
export function calorieFloor(profile: UserProfile): number {
  return Math.ceil(Math.max(calculateBMR(profile), ABSOLUTE_FLOOR[profile.gender] ?? ABSOLUTE_FLOOR.male) / 10) * 10;
}

// Date-only strings parse as UTC, so DST can't skew day counts.
function dayNumber(date: string): number {
  return Date.parse(date.slice(0, 10)) / DAY_MS;
}

function formatRate(rate: number): string {
  const rounded = Math.round(rate * 10) / 10 || 0; // || 0 turns -0 into 0
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} lb/week`;
}

// lb/week from a least-squares line over real dates, so gaps between weigh-ins
// count as time and one odd reading has limited pull. Null when there isn't
// enough to go on.
function trendRate(entries: WeightEntry[], today: string, changedOn: string | undefined): number | null {
  const now = dayNumber(today);
  const changed = changedOn ? dayNumber(changedOn) : NaN;
  const usable = entries
    .map((e) => ({ day: dayNumber(e.date), lbs: e.weightLbs }))
    // A weigh-in only says something about the current calories if it came
    // after they were set. (NaN compares false, so no date means no limit.)
    .filter((p) => p.day <= now && !(p.day <= changed));
  if (usable.length === 0) return null;

  const last = Math.max(...usable.map((p) => p.day));
  if (now - last > MAX_AGE_DAYS) return null;
  const points = usable.filter((p) => p.day >= last - WINDOW_DAYS);
  const first = Math.min(...points.map((p) => p.day));
  if (points.length < MIN_WEIGH_INS || last - first < MIN_SPAN_DAYS) return null;
  // Two readings in each half, so a single one can't anchor either end.
  const middle = (first + last) / 2;
  if (points.filter((p) => p.day < middle).length < 2 || points.filter((p) => p.day > middle).length < 2) return null;

  const meanDay = points.reduce((sum, p) => sum + p.day, 0) / points.length;
  const meanLbs = points.reduce((sum, p) => sum + p.lbs, 0) / points.length;
  const covariance = points.reduce((sum, p) => sum + (p.day - meanDay) * (p.lbs - meanLbs), 0);
  const variance = points.reduce((sum, p) => sum + (p.day - meanDay) ** 2, 0);
  return (covariance / variance) * 7;
}

// Suggests a calorie change but never makes one; applyAdaptiveAdjustment() does
// that once the user accepts. `today` is the user's local YYYY-MM-DD.
export function calculateAdaptiveAdjustment(
  profile: UserProfile,
  weightEntries: WeightEntry[],
  today: string,
): AdaptiveAdjustment {
  const calories = calculateMacroTargets(profile).calories;
  const plan = readStoredPlan(profile);
  const none = (status: AdaptiveStatus, reason: string, weeklyRate: number | null = null): AdaptiveAdjustment =>
    ({ status, shouldAdjust: false, newCalories: calories, adjustment: 0, weeklyRate, reason });

  // The coach works from a free-text goal (a marathon, say) that target weight
  // alone can't stand in for, and challenge phases set their own calories.
  if (profile.goal === 'ai_coach') {
    return none('coached', "Your coach sets these targets, so they don't change automatically. Tell the coach how your weight is trending to have them reviewed.");
  }
  if (profile.goal === 'challenge') {
    return none('coached', "Your challenge phase sets these targets, so they don't change automatically.");
  }
  if (!hasPace(profile.goal)) return none('not_applicable', 'Your goal has no weekly pace to adjust for.');

  const rate = trendRate(weightEntries, today, plan?.setAt);
  if (rate === null) {
    if (plan?.setAt && dayNumber(today) - dayNumber(plan.setAt) <= MIN_SPAN_DAYS) {
      return none('cooldown', `Calories were last set on ${plan.setAt}. Give it two weeks of new weigh-ins before changing them again.`);
    }
    return none('insufficient_data', `Needs at least ${MIN_WEIGH_INS} recent weigh-ins spread over 2 weeks${plan?.setAt ? ' since your calories last changed' : ''} to check your plan against your progress.`);
  }

  const losing = profile.goal === 'fat_loss';
  const pace = plan?.pace;
  const progress = losing ? -rate : rate; // positive = toward the goal
  const slowBelow = pace ? pace * 0.6 : losing ? 0.5 : 0.2;
  const fastAbove = losing ? TOO_FAST_LOSS : Math.max(TOO_FAST_GAIN, (pace ?? 0) * 1.5);
  const trend = `${formatRate(rate)}${pace ? `, planned ${losing ? '-' : '+'}${pace}` : ''}`;

  let change: number;
  let finding: string;
  if (progress > fastAbove) {
    change = losing ? 150 : -100;
    finding = `${losing ? 'Losing' : 'Gaining'} faster than is ideal (${trend}).`;
  } else if (progress < slowBelow) {
    const reached = losing
      ? profile.currentWeightLbs <= profile.targetWeightLbs
      : profile.currentWeightLbs >= profile.targetWeightLbs;
    if (reached) return none('target_reached', "You've reached your target weight. Set a new goal when you're ready.", rate);
    const stalled = progress < slowBelow / 2;
    change = losing ? (stalled ? -200 : -100) : 150;
    finding = `${stalled ? 'Progress has stalled' : 'Progress is slower than planned'} (${trend}).`;
  } else {
    return none('on_track', `No calorie change needed (${trend}).`, rate);
  }

  if (change < 0) {
    const floor = calorieFloor(profile);
    change = Math.max(change, floor - calories);
    if (change > -MIN_USEFUL_CUT) {
      return none('at_floor', `${finding} Your calories are already at or near your ${floor} kcal minimum, so eating less isn't recommended. Moving more or choosing a slower pace is safer.`, rate);
    }
  }
  const newCalories = Math.round(calories + change);
  const adjustment = newCalories - calories;
  return {
    status: 'adjust',
    shouldAdjust: true,
    newCalories,
    adjustment,
    weeklyRate: rate,
    reason: `${finding} Suggested: ${Math.round(Math.abs(adjustment))} kcal ${adjustment < 0 ? 'less' : 'more'} a day, from ${Math.round(calories)} to ${newCalories}.`,
  };
}

// Returns the nutritionTargetOverride to save for an accepted suggestion.
// Setting setAt to today is what starts the cooldown.
export function applyAdaptiveAdjustment(profile: UserProfile, suggestion: AdaptiveAdjustment, today: string): string | null {
  if (!suggestion.shouldAdjust || suggestion.weeklyRate === null) return profile.nutritionTargetOverride ?? null;
  const macros = calculateMacroTargets(profile);
  const plan = readStoredPlan(profile);

  // Protein stays put. Carbs take the change, then fat once carbs hit 50 g.
  const wantedCarbs = macros.carbs + Math.round(suggestion.adjustment / 4);
  const carbs = Math.max(wantedCarbs, Math.min(macros.carbs, 50));
  const fat = Math.max(macros.fat - Math.round(((carbs - wantedCarbs) * 4) / 9), Math.min(macros.fat, 30));

  const updated: StoredPlan = {
    calories: suggestion.newCalories,
    protein: macros.protein,
    carbs,
    fat,
    // Older app versions and the coach prompt read the pace from this text.
    reason: `${plan?.pace ? `Goal & pace: ${plan.pace} lb/week; ` : ''}adjusted ${suggestion.adjustment > 0 ? '+' : ''}${Math.round(suggestion.adjustment)} kcal for a ${formatRate(suggestion.weeklyRate)} trend`,
    setAt: today,
    pace: plan?.pace,
    adaptive: {
      offset: (plan?.adaptive?.offset ?? 0) + suggestion.adjustment,
      date: today,
      previousCalories: macros.calories,
      weeklyRate: Math.round(suggestion.weeklyRate * 100) / 100,
    },
  };
  return JSON.stringify(updated);
}

export function caloriesForPace(profile: UserProfile, pace: number): number {
  const dailyDelta = Math.round((pace * KCAL_PER_LB) / 7 / 10) * 10;
  const base = calculateTDEE(profile) + (profile.goal === 'fat_loss' ? -dailyDelta : dailyDelta);
  // Applied adjustments correct the TDEE estimate, so they outlive a pace
  // change, but they can't take the new pace below the floor.
  const offset = readStoredPlan(profile)?.adaptive?.offset ?? 0;
  return offset < 0 ? Math.max(base + offset, Math.min(base, calorieFloor(profile))) : base + offset;
}

// Returns the nutritionTargetOverride to save after an edit on Goal & pace.
// `tappedPace` is set only when the user picked a pace; `shownPace` is the one
// on screen. Calories are recalculated only if the goal or pace really changed,
// so nudging target weight can't undo an applied adjustment or a coach target.
export function planAfterGoalEdit(
  profile: UserProfile,
  patch: Partial<UserProfile>,
  tappedPace: number | undefined,
  shownPace: number,
  today: string,
): string | null {
  const current = profile.nutritionTargetOverride ?? null;
  const plan = readStoredPlan(profile);
  const next = { ...profile, ...patch };
  const goalChanged = next.goal !== profile.goal;
  if (!goalChanged && plan && (tappedPace === undefined || tappedPace === plan.pace)) return current;
  // Goals without a pace use the standard calculation.
  if (!hasPace(next.goal)) return goalChanged ? null : current;

  // A new goal starts from the formula, without past adjustments.
  if (goalChanged) next.nutritionTargetOverride = null;
  const pace = tappedPace ?? shownPace;
  const calories = caloriesForPace(next, pace);
  const protein = Math.round(2.2 * next.currentWeightLbs * 0.453592);
  const fat = Math.round((calories * 0.25) / 9);
  const carbs = Math.max(50, Math.round((calories - protein * 4 - fat * 9) / 4));
  const updated: StoredPlan = {
    calories, protein, carbs, fat,
    reason: `Goal & pace: ${pace} lb/week`,
    setAt: today,
    pace,
    adaptive: readStoredPlan(next)?.adaptive,
  };
  return JSON.stringify(updated);
}
