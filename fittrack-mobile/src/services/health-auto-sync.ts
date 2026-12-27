// Automatic Apple Health sync: when the app comes to the foreground, on iOS
// background fetch, and when HealthKit reports new samples. It is silent; the
// Apple Health screen's "Last synced" shows the result. See
// docs/health-auto-sync.md for what iOS does and doesn't allow.
//
// App.tsx imports this file and calls startHealthAutoSync() at module level.
// That matters: when iOS launches the app in the background, the task must be
// defined and the observers registered without any screen being opened.
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import * as BackgroundFetch from 'expo-background-fetch';
import * as TaskManager from 'expo-task-manager';
import * as api from './api';
import { track } from './analytics';
import { getToken, getUser, getValue, saveValue } from './auth-storage';
import { getHealthKitStatus, syncHealthKitToServer } from './healthkit';
import { importHealthKitActivities } from './activity-sync';
import {
  OBSERVED_TYPES, backgroundResult, createBurstFilter, createSyncGate, decideAutoSync, formatSyncRecord, parseSyncRecord,
  type AutoSyncOutcome, type AutoSyncTrigger,
} from './health-auto-sync-logic';

export const HEALTH_SYNC_TASK = 'health-auto-sync';

// Separate from healthkit.ts's "last sync", which a manual sync also updates
// when some days failed. Only a sync without errors counts here.
const LAST_FULL_SYNC_KEY = 'healthkit_last_full_sync';
const LAST_WEIGH_IN_KEY = 'healthkit_auto_last_weigh_in';

const gate = createSyncGate<AutoSyncOutcome>();

// ==================== Sync ====================

// Never rejects. Triggers that arrive during a sync get that sync's outcome.
export function runAutoSync(trigger: AutoSyncTrigger): Promise<AutoSyncOutcome> {
  return gate.runAuto(() => attemptSync(trigger));
}

async function attemptSync(trigger: AutoSyncTrigger): Promise<AutoSyncOutcome> {
  const nothing = { synced: 0, errors: 0, hasData: false };
  let userId: string;
  let days: number;
  try {
    const { available, enabled } = await getHealthKitStatus();
    const [token, user] = enabled ? await Promise.all([getToken(), getUser()]) : [null, null];
    const decision = decideAutoSync({
      available,
      enabled,
      signedIn: !!token && !!user,
      lastSync: user ? parseSyncRecord(await getValue(LAST_FULL_SYNC_KEY), user.id) : null,
      now: Date.now(),
    });
    if ('skip' in decision) return { status: decision.skip, ...nothing };
    userId = user!.id;
    days = decision.days;
  } catch (e) {
    // SecureStore can't be read while the phone is locked. Nor can Health.
    console.warn(`Health auto-sync (${trigger}) could not start:`, e);
    return { status: 'failed', ...nothing };
  }

  let tracked = false;
  try {
    // No permission request: that could show a prompt nobody asked for.
    const result = await syncHealthKitToServer(
      api.saveDailyActivity, (entry) => saveNewWeighIn(userId, entry), days, undefined,
      { strict: true, syncWorkouts: importHealthKitActivities },
    );
    track('healthkit_sync', { result: result.errors > 0 ? 'failure' : 'success', sample_count: result.synced });
    tracked = true;
    if (result.errors > 0) return { status: 'failed', ...result };
    await saveValue(LAST_FULL_SYNC_KEY, formatSyncRecord(userId, Date.now()));
    return { status: 'synced', ...result };
  } catch (e) {
    if (!tracked) track('healthkit_sync', { result: 'failure' });
    console.warn(`Health auto-sync (${trigger}) failed:`, e);
    return { status: 'failed', ...nothing };
  }
}

// Every sync reads the latest weigh-in, however old. Sending it each time would
// keep undoing a weight the user corrected or deleted in the app, so it's sent
// once. "Sync now" still always sends it.
async function saveNewWeighIn(userId: string, entry: { date: string; weightLbs: number; bodyFatPercent?: number }): Promise<void> {
  const weighIn = JSON.stringify([userId, entry.date, entry.weightLbs, entry.bodyFatPercent ?? null]);
  if ((await getValue(LAST_WEIGH_IN_KEY)) === weighIn) return;
  await api.addWeightEntry(entry);
  await saveValue(LAST_WEIGH_IN_KEY, weighIn);
}

// Wraps "Sync now" and "Re-sync" so they don't overlap an automatic sync, and
// so a successful one counts for the throttle. Rejects if `sync` does.
export function runManualSync<R extends { errors: number }>(sync: () => Promise<R>): Promise<R> {
  return gate.runManual(async () => {
    const result = await sync();
    if (result.errors === 0) {
      try {
        const user = await getUser();
        if (user) await saveValue(LAST_FULL_SYNC_KEY, formatSyncRecord(user.id, Date.now()));
      } catch (e) {
        // Costs one unneeded automatic sync, no more.
        console.warn('Could not record the Health sync:', e);
      }
    }
    return result;
  });
}

// ==================== Background triggers ====================

TaskManager.defineTask(HEALTH_SYNC_TASK, async () => {
  // If the app was launched while the phone was locked, the first try failed.
  void startHealthAutoSync();
  return BackgroundFetch.BackgroundFetchResult[backgroundResult(await runAutoSync('background-fetch'))];
});

// Does nothing unless Health sync is on. Safe to call repeatedly. Never rejects.
export async function startHealthAutoSync(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  try {
    const { available, enabled } = await getHealthKitStatus();
    if (!available || !enabled) return;
    registerObservers();
    await registerBackgroundFetch();
  } catch (e) {
    console.warn('Could not start Health auto-sync:', e);
  }
}

// For when Health sync is turned off. react-native-health can't remove
// observers, so those stay until the app restarts, but runAutoSync() then skips.
export async function stopHealthAutoSync(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  try {
    if (await TaskManager.isTaskRegisteredAsync(HEALTH_SYNC_TASK)) {
      await BackgroundFetch.unregisterTaskAsync(HEALTH_SYNC_TASK);
    }
  } catch (e) {
    console.warn('Could not stop Health background sync:', e);
  }
}

async function registerBackgroundFetch(): Promise<void> {
  // Denied or Restricted: Background App Refresh is off. The other triggers
  // still work, and this is checked again next time the app is opened.
  if ((await BackgroundFetch.getStatusAsync()) !== BackgroundFetch.BackgroundFetchStatus.Available) return;
  if (await TaskManager.isTaskRegisteredAsync(HEALTH_SYNC_TASK)) return;
  await BackgroundFetch.registerTaskAsync(HEALTH_SYNC_TASK, {
    minimumInterval: 60 * 60, // Seconds. The least iOS waits, not a schedule.
    stopOnTerminate: false,
    startOnBoot: true,
  });
}

let observersRegistered = false;

// setObserver() is deprecated in favor of initializeBackgroundObservers(), which
// has to be called from an AppDelegate that Expo generates for us.
//
// It also turns on background delivery, so iOS launches or wakes the app for new
// samples. The observers themselves live only as long as the process: they exist
// once the app has run since install or restart, and each launch registers them
// again. Registering fires each one once, which the throttle absorbs.
function registerObservers(): void {
  const native = NativeModules.AppleHealthKit;
  if (observersRegistered || !native?.setObserver) return;
  observersRegistered = true;
  const isNewBurst = createBurstFilter();
  const emitter = new NativeEventEmitter(native);
  for (const type of OBSERVED_TYPES) {
    try {
      emitter.addListener(`healthKit:${type}:sample`, () => {
        if (isNewBurst()) void runAutoSync('healthkit-observer');
      });
      native.setObserver({ type });
    } catch (e) {
      console.warn(`Could not observe ${type} in Health:`, e);
    }
  }
}
