import type { FoodLogEntry, MealType } from '../types';

// Maps food log entries to Apple Health samples. Every sample carries its
// entry's id, which is how it's found again to replace or delete it.

export type HealthFoodType = 'energy' | 'protein' | 'carbs' | 'fat';

export interface HealthFoodSample {
  entryId: string;
  type: HealthFoodType;
  value: number; // kcal for energy, grams for the rest
  date: number; // ms since 1970
  foodName: string;
}

export interface HealthFoodBatch {
  entryIds: string[];
  samples: HealthFoodSample[];
}

// Range of the "Add food from the last 30 days" button on the Apple Health screen.
export const FOOD_BACKFILL_DAYS = 30;

// An entry has a day and a meal but no time, and Health needs one.
const MEAL_TIMES: Record<MealType, [hour: number, minute: number]> = {
  breakfast: [8, 0],
  lunch: [12, 30],
  snack: [15, 30],
  dinner: [19, 0],
};

function sampleTime(date: string, meal: MealType, now: Date): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  // Logged for a day that hasn't started here, e.g. after flying west.
  if (new Date(year, month - 1, day).getTime() > now.getTime()) return null;
  const [hour, minute] = MEAL_TIMES[meal] ?? [12, 0];
  // Dinner logged at noon: now, not a time still to come.
  return Math.min(new Date(year, month - 1, day, hour, minute).getTime(), now.getTime());
}

// Zero and missing nutrients get no sample. An empty result means the entry
// should have nothing in Health.
export function foodEntryToHealthSamples(entry: FoodLogEntry, now: Date): HealthFoodSample[] {
  const { id: entryId, foodName } = entry;
  const date = sampleTime(entry.date, entry.meal, now);
  if (!entryId || date === null) return [];
  const values: [HealthFoodType, number][] = [
    ['energy', entry.calories],
    ['protein', entry.protein],
    ['carbs', entry.carbs],
    ['fat', entry.fat],
  ];
  return values
    .map(([type, value]) => ({ entryId, type, value: Math.round(value * 100) / 100, date, foodName }))
    .filter((s) => Number.isFinite(s.value) && s.value > 0);
}

// One batch per write to Health, each entry id in exactly one of them. Batches
// keep a failed write from affecting more than `batchSize` entries.
export function planFoodBackfill(entries: FoodLogEntry[], now: Date, batchSize = 50): HealthFoodBatch[] {
  const byId = new Map<string, FoodLogEntry>();
  for (const entry of entries) if (entry.id) byId.set(entry.id, entry);
  const unique = [...byId.values()];
  const batches: HealthFoodBatch[] = [];
  for (let i = 0; i < unique.length; i += batchSize) {
    const batch = unique.slice(i, i + batchSize);
    batches.push({
      entryIds: batch.map((e) => e.id!),
      samples: batch.flatMap((e) => foodEntryToHealthSamples(e, now)),
    });
  }
  return batches;
}
