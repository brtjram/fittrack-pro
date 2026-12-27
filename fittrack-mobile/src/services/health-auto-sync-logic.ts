// The decisions behind automatic Apple Health sync. No React Native imports, so
// the evals run this file as is.

export const AUTO_SYNC_THROTTLE_MS = 15 * 60 * 1000;
export const OBSERVER_BURST_MS = 30 * 1000;
export const MIN_SYNC_DAYS = 2; // Last night's sleep starts yesterday.
export const MAX_SYNC_DAYS = 7;

// An automatic sync older than this is presumed dead (iOS suspended the app in
// the middle of it), so it no longer holds up the next one.
const STALE_SYNC_MS = 5 * 60 * 1000;
// How long "Sync now" waits for an automatic sync to finish before going ahead.
const MANUAL_WAIT_MS = 10 * 1000;

// What to observe in HealthKit. react-native-health can't do the others we read:
// - BodyMass isn't in its supportedEvents, and emitting it is an error.
// - SleepAnalysis is, but its quantityTypeFromName() doesn't know the name and
//   falls back to *workouts*.
// Both are read by every sync anyway, whatever triggered it — workouts too,
// since off-plan exercise import (activity-sync.ts) rides along on each sync.
export const OBSERVED_TYPES = ['StepCount', 'ActiveEnergyBurned', 'HeartRate'] as const;

export type AutoSyncTrigger = 'foreground' | 'background-fetch' | 'healthkit-observer';

export type AutoSyncSkip = 'skipped-unavailable' | 'skipped-disabled' | 'skipped-logged-out' | 'skipped-throttled';

export interface AutoSyncOutcome {
  status: 'synced' | 'failed' | AutoSyncSkip;
  synced: number; // days saved
  errors: number; // days that failed
  hasData: boolean;
}

// `lastSync` is the last sync that fully succeeded, in ms. Null: never.
export function isThrottled(lastSync: number | null, now: number): boolean {
  if (lastSync === null) return false;
  const age = now - lastSync;
  // Negative if the clock was moved back. Don't wait for it to catch up.
  return age >= 0 && age < AUTO_SYNC_THROTTLE_MS;
}

// Local calendar days, so neither the time of day nor a 23 or 25-hour day matters.
function dayNumber(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
}

export function syncWindowDays(lastSync: number | null, now: number): number {
  if (lastSync === null || lastSync > now) return MAX_SYNC_DAYS;
  const days = dayNumber(now) - dayNumber(lastSync) + 1;
  return Math.min(MAX_SYNC_DAYS, Math.max(MIN_SYNC_DAYS, days));
}

export function decideAutoSync(state: {
  available: boolean;
  enabled: boolean;
  signedIn: boolean;
  lastSync: number | null;
  now: number;
}): { skip: AutoSyncSkip } | { days: number } {
  if (!state.available) return { skip: 'skipped-unavailable' };
  if (!state.enabled) return { skip: 'skipped-disabled' };
  if (!state.signedIn) return { skip: 'skipped-logged-out' };
  if (isThrottled(state.lastSync, state.now)) return { skip: 'skipped-throttled' };
  return { days: syncWindowDays(state.lastSync, state.now) };
}

// Names in expo-background-fetch's BackgroundFetchResult.
export function backgroundResult(outcome: AutoSyncOutcome): 'NewData' | 'NoData' | 'Failed' {
  if (outcome.status === 'failed') return 'Failed';
  return outcome.status === 'synced' && outcome.hasData ? 'NewData' : 'NoData';
}

// The last full sync is stored with the user it was for: someone else signing in
// on this phone has nothing synced yet.
export function formatSyncRecord(userId: string, now: number): string {
  return JSON.stringify({ userId, at: now });
}

export function parseSyncRecord(value: string | null, userId: string): number | null {
  try {
    const record = JSON.parse(value ?? 'null');
    return record?.userId === userId && Number.isFinite(record.at) ? record.at : null;
  } catch {
    return null;
  }
}

// True for the first event of a burst, false for the rest of it. The first
// rather than the last: in the background iOS may suspend the app moments after
// an event, so a timer that waits for the burst to end might never fire.
export function createBurstFilter(now: () => number = Date.now): () => boolean {
  let last: number | null = null;
  return () => {
    const t = now();
    if (last !== null && t >= last && t - last < OBSERVER_BURST_MS) return false;
    last = t;
    return true;
  };
}

// Keeps syncs from overlapping. Automatic triggers share the one in progress;
// a manual sync takes its turn after it, because it covers more days.
export function createSyncGate<T>(now: () => number = Date.now) {
  let auto: { promise: Promise<T>; startedAt: number } | null = null;
  let manual: Promise<unknown> | null = null;

  return {
    runAuto(sync: () => Promise<T>): Promise<T> {
      if (auto && now() - auto.startedAt < STALE_SYNC_MS) return auto.promise;
      const waitFor = manual;
      const promise = (async () => {
        await waitFor?.catch(() => {});
        return sync();
      })();
      const entry = { promise, startedAt: now() };
      auto = entry;
      const clear = () => { if (auto === entry) auto = null; };
      promise.then(clear, clear);
      return promise;
    },

    runManual<R>(sync: () => Promise<R>): Promise<R> {
      const waitFor = auto?.promise;
      const promise = (async () => {
        if (waitFor) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, MANUAL_WAIT_MS); });
          await Promise.race([waitFor.then(() => {}, () => {}), timeout]);
          clearTimeout(timer);
        }
        return sync();
      })();
      manual = promise;
      const clear = () => { if (manual === promise) manual = null; };
      promise.then(clear, clear);
      return promise;
    },
  };
}
