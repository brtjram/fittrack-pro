import type { UserProfile, MacroTargets, DailyActivity, ActivityCategory } from '../types';
import { movingAverage } from '../utils';

const ACTIVITY_MULTIPLIERS = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
};

const GOAL_ADJUSTMENTS = {
  fat_loss: -0.22,
  muscle_gain: 0.15,
  recomp: -0.05,
  maintain: 0,
  ai_coach: 0,
  challenge: 0,
};

const PROTEIN_PER_KG = 2.2;
const LBS_TO_KG = 0.453592;
const FAT_CALORIE_PERCENT = 0.25;
const CALORIES_PER_G_PROTEIN = 4;
const CALORIES_PER_G_CARB = 4;
const CALORIES_PER_G_FAT = 9;

export function calculateBMR(profile: UserProfile): number {
  const weightKg = profile.currentWeightLbs * LBS_TO_KG;
  const base = 10 * weightKg + 6.25 * profile.heightCm - 5 * profile.age;
  return profile.gender === 'male' ? base + 5 : base - 161;
}

export function calculateTDEE(profile: UserProfile): number {
  const bmr = calculateBMR(profile);
  return Math.round(bmr * ACTIVITY_MULTIPLIERS[profile.activityLevel]);
}

export function calculateMacroTargets(profile: UserProfile): MacroTargets {
  if (profile.nutritionTargetOverride) {
    try {
      const override = JSON.parse(profile.nutritionTargetOverride) as Partial<MacroTargets>;
      if (typeof override.calories === 'number') {
        return {
          calories: override.calories,
          protein: override.protein ?? 0,
          carbs: override.carbs ?? 0,
          fat: override.fat ?? 0,
        };
      }
    } catch {
      // ignore parse errors, fall through to calculated targets
    }
  }

  const tdee = calculateTDEE(profile);
  const goalAdjustment = GOAL_ADJUSTMENTS[profile.goal];
  const targetCalories = Math.round(tdee * (1 + goalAdjustment));

  const weightKg = profile.currentWeightLbs * LBS_TO_KG;
  const protein = Math.round(PROTEIN_PER_KG * weightKg);
  const fat = Math.round((targetCalories * FAT_CALORIE_PERCENT) / CALORIES_PER_G_FAT);
  const proteinCalories = protein * CALORIES_PER_G_PROTEIN;
  const fatCalories = fat * CALORIES_PER_G_FAT;
  const carbs = Math.round((targetCalories - proteinCalories - fatCalories) / CALORIES_PER_G_CARB);

  return {
    calories: targetCalories,
    protein,
    carbs: Math.max(carbs, 50),
    fat,
  };
}

export function getActivityAdjustedCalories(
  baseCalories: number,
  activities: DailyActivity[],
  assumedActivityLevel: string,
): number {
  if (activities.length === 0) return baseCalories;

  const avgSteps = movingAverage(activities.map(a => a.steps), 7);
  const activityCategory = categorizeActivity(avgSteps);

  const activityMap: Record<string, number> = {
    sedentary: 0, light: 1, moderate: 2, active: 3,
  };
  const assumedMap: Record<string, number> = {
    sedentary: 0, light: 1, moderate: 2, active: 3, very_active: 4,
  };

  const diff = activityMap[activityCategory] - (assumedMap[assumedActivityLevel] ?? 2);

  if (diff > 0) return baseCalories + diff * 100;
  if (diff < 0) return baseCalories + diff * 75;
  return baseCalories;
}

export function categorizeActivity(steps: number): ActivityCategory {
  if (steps < 5000) return 'sedentary';
  if (steps < 7500) return 'light';
  if (steps < 10000) return 'moderate';
  return 'active';
}

export function adjustMacrosForCalories(baseMacros: MacroTargets, newCalories: number): MacroTargets {
  const proteinCalories = baseMacros.protein * CALORIES_PER_G_PROTEIN;
  const remaining = newCalories - proteinCalories;
  const fat = Math.round((remaining * 0.35) / CALORIES_PER_G_FAT);
  const carbs = Math.round((remaining - fat * CALORIES_PER_G_FAT) / CALORIES_PER_G_CARB);

  return {
    calories: newCalories,
    protein: baseMacros.protein,
    carbs: Math.max(carbs, 50),
    fat: Math.max(fat, 30),
  };
}
