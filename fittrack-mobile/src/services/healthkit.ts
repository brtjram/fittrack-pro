import { Platform } from 'react-native';
import { mapHealthKitActivity, type ActivityLog } from '@fittrack/core';
import { saveValue, getValue, removeValue } from './auth-storage';

// HealthKit types we care about
const HK_STEP_COUNT = 'HKQuantityTypeIdentifierStepCount';
const HK_ACTIVE_ENERGY = 'HKQuantityTypeIdentifierActiveEnergyBurned';
const HK_BODY_MASS = 'HKQuantityTypeIdentifierBodyMass';
const HK_HEART_RATE = 'HKQuantityTypeIdentifierHeartRate';
const HK_SLEEP_ANALYSIS = 'HKCategoryTypeIdentifierSleepAnalysis';

// Sleep sample values that represent time actually asleep — excludes
// "INBED" (in bed but not necessarily asleep) and "AWAKE" (woke up during
// the night). Covers both the legacy single-stage API ("ASLEEP") and the
// watchOS 9+ sleep-stage API (CORE/DEEP/REM), per react-native-health's
// RCTAppleHealthKit+Queries.m value mapping.
const ASLEEP_VALUES = new Set(['ASLEEP', 'CORE', 'DEEP', 'REM']);

// Asleep samples at most this far apart belong to the same sleep. Long enough
// for a wakeful stretch in the night, short enough to leave a daytime nap alone.
const MAX_SLEEP_GAP_MS = 3 * 60 * 60 * 1000;

// Range of the "Re-sync last 60 days" button on the Apple Health screen.
export const RESYNC_DAYS = 60;

const HEALTHKIT_ENABLED_KEY = 'healthkit_enabled';
const HEALTHKIT_LAST_SYNC_KEY = 'healthkit_last_sync';

// Lazy-load react-native-health to avoid crashes on non-iOS
let AppleHealthKit: any = null;

function getHealthKit() {
  if (Platform.OS !== 'ios') return null;
  if (!AppleHealthKit) {
    try {
      // react-native-health's index.js does `module.exports = HealthKit` —
      // a plain CommonJS export with no `.default` — so `.default` here was
      // always undefined, making every call silently report unavailable.
      AppleHealthKit = require('react-native-health');
    } catch {
      return null;
    }
  }
  return AppleHealthKit;
}

export interface HealthKitDayData {
  date: string;
  steps: number;
  activeCalories: number;
  restingHeartRate: number | null;
  sleepHours: number | null; // 0: none, but sleep samples ended this day (see getSleepAnalysis)
  weight: number | null; // in lbs
  bodyFatPercent: number | null;
}

export interface HealthKitBodyMetrics {
  heightCm: number | null;
  bodyFatPercent: number | null;
}

export interface HealthKitStatus {
  available: boolean;
  enabled: boolean;
  lastSync: string | null;
}

// ==================== Status ====================

export async function getHealthKitStatus(): Promise<HealthKitStatus> {
  const hk = getHealthKit();
  if (!hk) return { available: false, enabled: false, lastSync: null };

  const isAvailable = await new Promise<boolean>((resolve) => {
    try {
      hk.isAvailable((error: string | null, available: boolean) => {
        resolve(!error && available);
      });
    } catch {
      resolve(false);
    }
  });

  if (!isAvailable) return { available: false, enabled: false, lastSync: null };

  const enabled = (await getValue(HEALTHKIT_ENABLED_KEY)) === 'true';
  const lastSync = await getValue(HEALTHKIT_LAST_SYNC_KEY);
  return { available: true, enabled, lastSync };
}

// Local calendar date of the last sync. Null if this phone has never synced (or
// the stored value can't be read), which callers treat as "unknown".
export async function getLastHealthSyncDate(): Promise<string | null> {
  try {
    const { lastSync } = await getHealthKitStatus();
    return lastSync ? toDateString(new Date(lastSync)) : null;
  } catch {
    return null;
  }
}

export async function setHealthKitEnabled(enabled: boolean): Promise<void> {
  if (enabled) {
    await saveValue(HEALTHKIT_ENABLED_KEY, 'true');
  } else {
    await removeValue(HEALTHKIT_ENABLED_KEY);
  }
}

// ==================== Permissions ====================

export function requestHealthKitPermissions(): Promise<boolean> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve(false); return; }

    const permissions = {
      permissions: {
        read: [
          hk.Constants.Permissions.Steps,
          hk.Constants.Permissions.ActiveEnergyBurned,
          hk.Constants.Permissions.BodyMass,
          hk.Constants.Permissions.HeartRate,
          hk.Constants.Permissions.BodyFatPercentage,
          hk.Constants.Permissions.Height,
          hk.Constants.Permissions.SleepAnalysis,
          // Workouts other apps recorded (e.g. a Garmin swim), so off-plan
          // exercise counts toward the week. Read-only; we never write
          // workouts back (that would double-count, see below).
          hk.Constants.Permissions.Workout,
        ],
        // Food only: workouts and steps come from other apps (e.g. Garmin), so
        // writing them would double-count. Denying these isn't an error here;
        // food-log.ts checks what was allowed.
        write: [
          hk.Constants.Permissions.EnergyConsumed,
          hk.Constants.Permissions.Protein,
          hk.Constants.Permissions.Carbohydrates,
          hk.Constants.Permissions.FatTotal,
        ],
      },
    };

    hk.initHealthKit(permissions, (error: string | null) => {
      if (error) {
        console.warn('HealthKit permission denied:', error);
        resolve(false);
      } else {
        resolve(true);
      }
    });
  });
}

// ==================== Data Queries ====================

// HealthKit buckets samples by the device's local calendar day (e.g. a
// startDate of local midnight), so converting through toISOString() here
// would shift the date across the UTC boundary for any non-UTC timezone —
// e.g. evening steps landing on "tomorrow", making "today" look like 0.
function toDateString(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getSteps(startDate: Date, endDate: Date, onError?: () => void): Promise<{ date: string; value: number }[]> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve([]); return; }

    // react-native-health's `period` option is in minutes and defaults to 60
    // (hourly buckets), despite the method being named getDailyStepCountSamples.
    // Without an explicit 1440 (24h) here, HealthKit returns ~24 rows per day
    // and only the last hourly bucket survives the by-date merge below,
    // making "today's steps" look like a single hour's worth.
    hk.getDailyStepCountSamples(
      { startDate: startDate.toISOString(), endDate: endDate.toISOString(), period: 24 * 60 },
      (err: string | null, results: Array<{ startDate: string; value: number }>) => {
        if (err) { console.warn('HealthKit getDailyStepCountSamples error:', err); onError?.(); }
        if (err || !results) { resolve([]); return; }

        // With period=24h HealthKit should return exactly one bucket per
        // calendar day, but a phone + paired Watch both recording steps can
        // still surface as more than one row landing on the same local day
        // (each already a same-day cumulative total, not a disjoint slice).
        // Summing those double/triple-counts the day — e.g. a real 7,388
        // step day reporting as 12,912. Taking the max is a no-op in the
        // normal single-row case and avoids the inflation in the multi-row
        // case, at the cost of (rarely) undercounting a day that
        // legitimately split into non-overlapping partial buckets.
        const byDate = new Map<string, number>();
        for (const r of results) {
          const d = toDateString(new Date(r.startDate));
          if (d === null) continue;
          byDate.set(d, Math.max(byDate.get(d) || 0, Math.round(r.value)));
        }
        resolve(Array.from(byDate.entries()).map(([date, value]) => ({ date, value })));
      },
    );
  });
}

function getActiveCalories(startDate: Date, endDate: Date, onError?: () => void): Promise<{ date: string; value: number }[]> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve([]); return; }

    hk.getActiveEnergyBurned(
      // Same period bug as getSteps: react-native-health's native query
      // defaults `period` to 60 (hourly buckets) when it's omitted. Each
      // hourly bucket is that hour's own sum (not a running daily total),
      // so without period=24h the by-date merge below — which takes the
      // max across rows to dedupe phone+Watch sources — was keeping only
      // the single highest-burning hour of the day instead of the full-day
      // total, e.g. a real ~180 kcal day reporting as ~40 kcal.
      {
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
        period: 24 * 60,
        ascending: true,
      },
      (err: string | null, results: Array<{ startDate: string; value: number }>) => {
        if (err) { console.warn('HealthKit getActiveEnergyBurned error:', err); onError?.(); }
        if (err || !results) { resolve([]); return; }

        // Same multi-source-per-day risk as getSteps above — take the max
        // rather than summing so a phone+Watch pair can't double-count.
        const byDate = new Map<string, number>();
        for (const r of results) {
          const d = toDateString(new Date(r.startDate));
          if (d === null) continue;
          byDate.set(d, Math.max(byDate.get(d) || 0, Math.round(r.value)));
        }
        resolve(Array.from(byDate.entries()).map(([date, value]) => ({ date, value })));
      },
    );
  });
}

function getLatestWeight(): Promise<{ date: string; value: number } | null> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve(null); return; }

    hk.getLatestWeight(
      { unit: 'pound' },
      (err: string | null, result: { value: number; startDate: string }) => {
        if (err) console.warn('HealthKit getLatestWeight error:', err);
        const date = result ? toDateString(new Date(result.startDate)) : null;
        if (err || !result || date === null) { resolve(null); return; }
        resolve({
          date,
          value: Math.round(result.value * 10) / 10,
        });
      },
    );
  });
}

function getLatestBodyFat(): Promise<{ date: string; value: number } | null> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve(null); return; }

    // The native module's percentUnit path already scales to 0-100 before
    // it reaches JS (see RCTAppleHealthKit+Methods_Body.m), so `value` here
    // is a percentage like 22.5, not a 0-1 fraction — no further scaling.
    hk.getLatestBodyFatPercentage(
      {},
      (err: string | null, result: { value: number; startDate: string }) => {
        if (err) console.warn('HealthKit getLatestBodyFatPercentage error:', err);
        const date = result ? toDateString(new Date(result.startDate)) : null;
        if (err || !result || date === null) { resolve(null); return; }
        resolve({ date, value: Math.round(result.value * 10) / 10 });
      },
    );
  });
}

function getLatestHeight(): Promise<{ date: string; value: number } | null> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve(null); return; }

    hk.getLatestHeight(
      { unit: 'meter' },
      (err: string | null, result: { value: number; startDate: string }) => {
        if (err) console.warn('HealthKit getLatestHeight error:', err);
        const date = result ? toDateString(new Date(result.startDate)) : null;
        if (err || !result || date === null) { resolve(null); return; }
        resolve({ date, value: Math.round(result.value * 100) });
      },
    );
  });
}

// One-shot read for profile-shaped fields (height, body fat) that a settings
// screen wants immediately, independent of the per-day activity/weight sync
// loop below — there's no "day" a height reading belongs to.
export async function getLatestBodyMetrics(): Promise<HealthKitBodyMetrics> {
  const [height, bodyFat] = await Promise.all([getLatestHeight(), getLatestBodyFat()]);
  return {
    heightCm: height?.value ?? null,
    bodyFatPercent: bodyFat?.value ?? null,
  };
}

function getRestingHeartRate(startDate: Date, endDate: Date): Promise<{ date: string; value: number }[]> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve([]); return; }

    hk.getHeartRateSamples(
      {
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
        ascending: true,
      },
      (err: string | null, results: Array<{ startDate: string; value: number }>) => {
        if (err) console.warn('HealthKit getHeartRateSamples error:', err);
        if (err || !results || results.length === 0) { resolve([]); return; }

        // Get the lowest reading per day as a resting estimate
        const byDate = new Map<string, number>();
        for (const r of results) {
          const d = toDateString(new Date(r.startDate));
          if (d === null) continue;
          const existing = byDate.get(d);
          if (!existing || r.value < existing) {
            byDate.set(d, Math.round(r.value));
          }
        }
        resolve(Array.from(byDate.entries()).map(([date, value]) => ({ date, value })));
      },
    );
  });
}

function getSleepAnalysis(startDate: Date, endDate: Date): Promise<{ date: string; value: number }[]> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk) { resolve([]); return; }

    hk.getSleepSamples(
      { startDate: startDate.toISOString(), endDate: endDate.toISOString(), ascending: true },
      (err: string | null, results: Array<{ startDate: string; endDate: string; value: string }>) => {
        if (err) console.warn('HealthKit getSleepSamples error:', err);
        if (err || !results) { resolve([]); return; }

        // A night's sleep is bucketed by the day it ends on (wake-up day),
        // not the day it started — an 11pm-7am session should count toward
        // "today", the day the user actually experiences the rest, matching
        // how Apple's own Health app attributes sleep. In-bed and awake
        // samples overlap with asleep samples for the same session, so only
        // ASLEEP_VALUES rows are counted to avoid double-counting duration.
        const samples = results
          .filter((r) => ASLEEP_VALUES.has(r.value))
          .map((r) => ({ start: new Date(r.startDate).getTime(), end: new Date(r.endDate).getTime() }))
          .filter((s) => s.end > s.start) // also drops unparseable dates
          .sort((a, b) => a.start - b.start);

        // An Apple Watch writes a night as many short stages, so the wake-up
        // day has to come from the whole sleep: taking each stage's own end
        // would leave the ones finishing before midnight on the previous day.
        const sleeps: { end: number; minutes: number }[] = [];
        const minutesByDate = new Map<string, number>();
        for (const { start, end } of samples) {
          // A day where only such early stages ended gets 0, so the sync can
          // clear what the per-stage rule saved there.
          minutesByDate.set(toDateString(new Date(end))!, 0);
          const minutes = (end - start) / 60000;
          const current = sleeps[sleeps.length - 1];
          if (current && start - current.end <= MAX_SLEEP_GAP_MS) {
            current.end = Math.max(current.end, end);
            current.minutes += minutes;
          } else {
            sleeps.push({ end, minutes });
          }
        }
        for (const { end, minutes } of sleeps) {
          const d = toDateString(new Date(end))!;
          minutesByDate.set(d, (minutesByDate.get(d) || 0) + minutes);
        }
        resolve(Array.from(minutesByDate.entries()).map(([date, minutes]) => ({ date, value: Math.round((minutes / 60) * 10) / 10 })));
      },
    );
  });
}

// Workouts other apps wrote to Apple Health (Garmin, Apple Watch, ...),
// mapped onto our activity types so they count toward the week like a
// hand-logged activity. Duration comes from start/end, not the sample's own
// duration field, whose unit varies by library version. Distance and
// calories are deliberately not imported: distance units vary too, and the
// deficit already counts the day's active energy.
export function fetchHealthKitWorkouts(days = 7): Promise<Omit<ActivityLog, 'id' | 'createdAt'>[]> {
  return new Promise((resolve) => {
    const hk = getHealthKit();
    if (!hk || typeof hk.getSamples !== 'function') { resolve([]); return; }

    const endDate = new Date();
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    startDate.setHours(0, 0, 0, 0);

    hk.getSamples(
      { startDate: startDate.toISOString(), endDate: endDate.toISOString(), type: 'Workout', ascending: true },
      (err: string | null, results: Array<{ activityName?: string; startDate: string; endDate: string; id?: string }>) => {
        // A denied Workout permission looks exactly like "no workouts" —
        // resolve empty rather than failing the whole sync over it.
        if (err || !results) { resolve([]); return; }
        const activities: Omit<ActivityLog, 'id' | 'createdAt'>[] = [];
        for (const r of results) {
          const start = new Date(r.startDate);
          const end = new Date(r.endDate);
          const date = toDateString(start);
          const durationMin = Math.round((end.getTime() - start.getTime()) / 60000);
          if (date === null || !(durationMin >= 1) || durationMin > 24 * 60) continue;
          activities.push({
            date,
            type: mapHealthKitActivity(r.activityName),
            durationMin,
            source: 'healthkit',
            startedAt: start.toISOString(),
            // Stable across syncs, so the server imports each workout once.
            externalId: r.id ?? `hk:${start.toISOString()}:${r.activityName ?? 'workout'}`,
          });
        }
        resolve(activities);
      },
    );
  });
}

// ==================== Sync ====================

// `onActivityError` is called if steps or active calories couldn't be read. They
// come back as 0, which can't be told apart from a day without any.
export async function fetchHealthKitData(days = 7, onActivityError?: () => void): Promise<HealthKitDayData[]> {
  const hk = getHealthKit();
  if (!hk) return [];

  const endDate = new Date();
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);
  // react-native-health's period-bucketed query (used by getSteps and
  // getActiveCalories below) anchors HealthKit's day buckets to `startDate`
  // itself, time-of-day included (RCTAppleHealthKit+Queries.m never zeros
  // the anchor's hour/minute — unlike its non-period sibling query, which
  // does). Left as "now minus N days", the anchor sits at whatever time you
  // happen to sync, so every bucket spans e.g. 7:48pm-to-7:48pm instead of
  // midnight-to-midnight, and the newest bucket — "today" — starts at the
  // exact instant of the query and is always empty. Zeroing the time here
  // pins the anchor to local midnight, so buckets line up with real
  // calendar days and today's (partial, still-forming) bucket correctly
  // covers midnight through now.
  startDate.setHours(0, 0, 0, 0);

  // Sleep counts toward the day it ends, but HealthKit only returns samples
  // that *start* inside the range. Read one extra day so the oldest night
  // keeps sleep that began before midnight, then drop the extra day: it's cut
  // off the same way, and syncing it would overwrite a full night.
  const sleepStartDate = new Date(startDate);
  sleepStartDate.setDate(sleepStartDate.getDate() - 1);
  const firstDate = toDateString(startDate)!;

  const [steps, calories, heartRates, sleepWithExtraDay, latestWt, latestBodyFat] = await Promise.all([
    getSteps(startDate, endDate, onActivityError),
    getActiveCalories(startDate, endDate, onActivityError),
    getRestingHeartRate(startDate, endDate),
    getSleepAnalysis(sleepStartDate, endDate),
    getLatestWeight(),
    getLatestBodyFat(),
  ]);
  const sleep = sleepWithExtraDay.filter((s) => s.date >= firstDate);

  // Merge all data by date — includes the weight/body-fat dates too (not
  // just steps/calories/heart-rate/sleep), otherwise a weigh-in or body-fat
  // reading on a day with no other Health data silently never made it into
  // `result` at all.
  const dates = new Set<string>();
  steps.forEach((s) => dates.add(s.date));
  calories.forEach((c) => dates.add(c.date));
  heartRates.forEach((h) => dates.add(h.date));
  sleep.forEach((s) => dates.add(s.date));
  if (latestWt) dates.add(latestWt.date);
  if (latestBodyFat) dates.add(latestBodyFat.date);

  const stepsMap = new Map(steps.map((s) => [s.date, s.value]));
  const calsMap = new Map(calories.map((c) => [c.date, c.value]));
  const hrMap = new Map(heartRates.map((h) => [h.date, h.value]));
  const sleepMap = new Map(sleep.map((s) => [s.date, s.value]));

  const result: HealthKitDayData[] = [];
  for (const date of Array.from(dates).sort()) {
    result.push({
      date,
      steps: stepsMap.get(date) || 0,
      activeCalories: calsMap.get(date) || 0,
      restingHeartRate: hrMap.get(date) || null,
      sleepHours: sleepMap.get(date) ?? null,
      weight: latestWt && latestWt.date === date ? latestWt.value : null,
      bodyFatPercent: latestBodyFat && latestBodyFat.date === date ? latestBodyFat.value : null,
    });
  }

  return result;
}

// `strict` is for automatic syncs, which can run while the phone is locked and
// Health unreadable. If steps or calories can't be read it throws before saving
// anything, rather than saving zeros over real days. And the last sync time only
// changes if every day was saved, since nobody is there to see that some weren't.
export async function syncHealthKitToServer(
  syncActivity: (data: { date: string; steps: number; activeCalories: number; restingHeartRate?: number; sleepHours?: number | null; source: string }) => Promise<void>,
  syncWeight: (data: { date: string; weightLbs: number; bodyFatPercent?: number }) => Promise<void>,
  days = 7,
  onProgress?: (done: number, total: number) => void,
  { strict = false, syncWorkouts }: {
    strict?: boolean;
    // Imports Apple Health workouts as activity logs. Best-effort: a failure
    // here counts as a sync error but never blocks steps/sleep/weight.
    syncWorkouts?: (activities: Omit<ActivityLog, 'id' | 'createdAt'>[]) => Promise<void>;
  } = {},
): Promise<{ synced: number; errors: number; hasData: boolean }> {
  let unreadable = false;
  const data = await fetchHealthKitData(days, () => { unreadable = true; });
  if (strict && unreadable) throw new Error('Health could not be read');
  let synced = 0;
  let errors = 0;
  // Distinguishes "Health genuinely has nothing yet" from "Health returned
  // nothing at all" — the latter usually means a data type's read permission
  // was silently denied (iOS grants/denies per-type without surfacing which),
  // so the UI can tell the user to go check Settings instead of pretending
  // the sync was healthy.
  const hasData = data.some((day) => day.steps > 0 || day.activeCalories > 0 || day.restingHeartRate != null || day.sleepHours != null || day.weight != null || day.bodyFatPercent != null);

  for (const [i, day] of data.entries()) {
    onProgress?.(i, data.length);
    try {
      // The latest weigh-in or body-fat reading can be older than the synced
      // range. No activity was read for its day, so saving this row would
      // overwrite that day's real steps and calories with 0.
      if (day.steps > 0 || day.activeCalories > 0 || day.restingHeartRate || day.sleepHours) {
        await syncActivity({
          date: day.date,
          steps: day.steps,
          activeCalories: day.activeCalories,
          ...(day.restingHeartRate ? { restingHeartRate: day.restingHeartRate } : {}),
          // Null clears the saved value; leaving it out keeps it.
          ...(day.sleepHours !== null ? { sleepHours: day.sleepHours || null } : {}),
          source: 'healthkit',
        });
      }
      synced++;

      // Body fat only means something attached to an actual weigh-in, so it
      // rides along with the weight sync rather than getting its own call.
      if (day.weight) {
        await syncWeight({
          date: day.date,
          weightLbs: day.weight,
          ...(day.bodyFatPercent ? { bodyFatPercent: day.bodyFatPercent } : {}),
        });
      }
    } catch (e) {
      console.warn('HealthKit sync error for', day.date, e);
      errors++;
    }
  }

  if (syncWorkouts) {
    try {
      const workouts = await fetchHealthKitWorkouts(days);
      if (workouts.length > 0) await syncWorkouts(workouts);
    } catch (e) {
      console.warn('HealthKit workout import error', e);
      errors++;
    }
  }

  // Record last sync time
  if (!strict || errors === 0) await saveValue(HEALTHKIT_LAST_SYNC_KEY, new Date().toISOString());

  return { synced, errors, hasData };
}
