// Food log changes, copied to Apple Health. Screens use these instead of the
// functions of the same name in api.ts.
//
// The server is the source of truth: a change is saved there first, and Health
// is updated in the background, where a failure is only logged.
import { Platform } from 'react-native';
import { FOOD_BACKFILL_DAYS, foodEntryToHealthSamples, planFoodBackfill, shiftDate, toDateString } from '@fittrack/core';
import type { FoodLogEntry } from '@fittrack/core';
import { FoodHealth } from '../../modules/food-health';
import * as api from './api';
import { getValue, removeValue, saveValue } from './auth-storage';
import { getHealthKitStatus, requestHealthKitPermissions } from './healthkit';

// Only set once the user turns the Nutrition switch off.
const FOOD_WRITE_OFF_KEY = 'healthkit_food_write_off';

const getNative = () => (Platform.OS === 'ios' ? FoodHealth : null);

// One Health write at a time, in order, so that deleting an entry right after
// editing it can't be overtaken by the edit.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

function inBackground(task: (native: NonNullable<typeof FoodHealth>) => Promise<unknown>): void {
  const native = getNative();
  if (!native) return;
  enqueue(() => task(native)).catch((e) => console.warn('Apple Health food sync error:', e));
}

// ==================== Setting ====================

export async function isFoodWriteEnabled(): Promise<boolean> {
  const native = getNative();
  if (!native || native.getWritableTypes().length === 0) return false;
  if ((await getValue(FOOD_WRITE_OFF_KEY)) === 'true') return false;
  return (await getHealthKitStatus()).enabled;
}

// Returns whether writing is now on: it stays off without permission.
export async function setFoodWriteEnabled(enabled: boolean): Promise<boolean> {
  if (!enabled) {
    await saveValue(FOOD_WRITE_OFF_KEY, 'true');
    return false;
  }
  await requestHealthKitPermissions();
  await removeValue(FOOD_WRITE_OFF_KEY);
  return isFoodWriteEnabled();
}

// ==================== Log, edit, delete ====================

function writeEntry(entry: FoodLogEntry | null): void {
  const id = entry?.id;
  if (!id) return;
  inBackground(async (native) => {
    if (await isFoodWriteEnabled()) await native.replaceEntries([id], foodEntryToHealthSamples(entry, new Date()));
  });
}

export async function addFoodLogEntry(entry: Omit<FoodLogEntry, 'id'>): Promise<void> {
  writeEntry(await api.addFoodLogEntry(entry));
}

export async function updateFoodLogEntry(entry: FoodLogEntry & { id: string }, patch: Partial<Omit<FoodLogEntry, 'id'>>): Promise<void> {
  await api.updateFoodLogEntry(entry.id, patch);
  writeEntry({ ...entry, ...patch });
}

// Move items to another meal slot the same day (item 26). Server first, then
// Health samples are replaced at the new meal's time (delete-by-id + re-save
// via replaceEntries), in the background — a Health failure never blocks.
// Returns how many entries the server moved.
export async function moveFoodLogEntries(
  entries: (FoodLogEntry & { id: string })[],
  toMeal: FoodLogEntry['meal'],
): Promise<number> {
  if (entries.length === 0) return 0;
  const fromMeal = entries[0].meal;
  if (fromMeal === toMeal) return 0;
  const { moved } = entries.length === 1
    ? await api.moveFoodLogEntries({ entryId: entries[0].id, toMeal })
    : await api.moveFoodLogEntries({ fromMeal, date: entries[0].date, toMeal });
  if (moved > 0) {
    const movedEntries = entries.map((e) => ({ ...e, meal: toMeal }));
    inBackground(async (native) => {
      if (await isFoodWriteEnabled()) {
        await native.replaceEntries(
          movedEntries.map((e) => e.id),
          movedEntries.flatMap((e) => foodEntryToHealthSamples(e, new Date())),
        );
      }
    });
  }
  return moved;
}

export async function deleteFoodLogEntry(id: string): Promise<void> {
  await api.deleteFoodLogEntry(id);
  // Even with writing turned off: the entry may have been copied before that.
  inBackground((native) => native.replaceEntries([id], []));
}

// ==================== Backfill ====================

// Safe to repeat: each entry replaces its own earlier samples. Returns how many
// entries are now in Health. Throws if the log can't be read or a write fails.
export function backfillFoodToHealth(): Promise<number> {
  // The log is read inside the queue, so an entry deleted meanwhile is removed
  // after this has finished, not written back by it.
  return enqueue(async () => {
    const native = getNative();
    if (!native || !(await isFoodWriteEnabled())) throw new Error('Writing food to Health is off');
    const today = toDateString();
    const entries = await api.getFoodLogByDateRangeOrThrow(shiftDate(today, 1 - FOOD_BACKFILL_DAYS), today);
    let written = 0;
    for (const { entryIds, samples } of planFoodBackfill(entries, new Date())) {
      await native.replaceEntries(entryIds, samples);
      written += new Set(samples.map((s) => s.entryId)).size;
    }
    return written;
  });
}
