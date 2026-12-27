import type { FoodLogEntry, MealType } from '../types';

// Moving logged food between meal slots on the same day (item 26): one item,
// or every item of a meal. Date, quantity and nutrition never change — only
// the slot — so day totals are preserved and slot totals shift.

export const MEAL_SLOTS: MealType[] = ['breakfast', 'lunch', 'dinner', 'snack'];

export function isMealSlot(value: unknown): value is MealType {
  return typeof value === 'string' && (MEAL_SLOTS as string[]).includes(value);
}

/** Slots a meal/item can move to: every slot except its current one. */
export function moveTargets(from: MealType): MealType[] {
  return MEAL_SLOTS.filter((meal) => meal !== from);
}

export interface MealMove {
  /** Move just this entry. Mutually exclusive with fromMeal. */
  entryId?: string;
  /** Move every entry of this meal on `date`. */
  fromMeal?: MealType;
  date?: string;
  toMeal: MealType;
}

/** Entries the move applies to (same-day, matching scope). */
export function entriesForMealMove(entries: FoodLogEntry[], move: MealMove): FoodLogEntry[] {
  if (move.entryId) return entries.filter((e) => e.id === move.entryId && e.meal !== move.toMeal);
  if (move.fromMeal && move.date && move.fromMeal !== move.toMeal) {
    return entries.filter((e) => e.meal === move.fromMeal && e.date === move.date);
  }
  return [];
}

/** New entry list with the move applied; untouched entries keep identity. */
export function applyMealMove(entries: FoodLogEntry[], move: MealMove): FoodLogEntry[] {
  const moving = new Set(entriesForMealMove(entries, move).map((e) => e.id));
  if (moving.size === 0) return entries;
  return entries.map((e) => (e.id && moving.has(e.id) ? { ...e, meal: move.toMeal } : e));
}
