// Testbed for the HealthKit sync/aggregation logic in ../healthkit.ts.
//
// There's no real HealthKit in CI or in a plain Jest run, so this mocks
// react-native-health at the JS bridge boundary and feeds it fixture data
// shaped like what the native module actually returns. That lets us pin
// two things a real device test can't easily catch on every change:
//   1. The *contract* healthkit.ts sends to the native module (dates,
//      periods) — this is where the "today always shows 0" bug lived: the
//      native query anchors day-buckets to whatever time-of-day `startDate`
//      carries, so a non-midnight startDate produces buckets that don't
//      line up with real calendar days.
//   2. How healthkit.ts parses and merges whatever native gives back
//      (multi-source dedup, sleep-stage filtering, date bucketing).
//
// Run: npm test --prefix fittrack-mobile

import { Platform } from 'react-native';

const mockHealthKit = {
  Constants: {
    // Real usage is `hk.Constants.Permissions.Steps` etc. — a Proxy that
    // echoes the property name back covers every permission key without
    // hand-listing them.
    Permissions: new Proxy(
      {},
      { get: (_target, prop: string) => prop },
    ),
  },
  isAvailable: jest.fn(),
  initHealthKit: jest.fn(),
  getDailyStepCountSamples: jest.fn(),
  getActiveEnergyBurned: jest.fn(),
  getHeartRateSamples: jest.fn(),
  getSleepSamples: jest.fn(),
  getLatestWeight: jest.fn(),
  getLatestBodyFatPercentage: jest.fn(),
  getLatestHeight: jest.fn(),
  getSamples: jest.fn(),
};

jest.mock('react-native-health', () => mockHealthKit);

// healthkit.ts pulls in auth-storage.ts (for the last-sync timestamp),
// which pulls in expo-secure-store — a native Expo module shipped as ESM
// that Jest's default transformIgnorePatterns doesn't cover. The testbed
// doesn't care about real token storage, so an in-memory stand-in sidesteps
// that transform entirely rather than widening it for the whole suite.
jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    setItemAsync: jest.fn(async (key: string, value: string) => { store.set(key, value); }),
    getItemAsync: jest.fn(async (key: string) => store.get(key) ?? null),
    deleteItemAsync: jest.fn(async (key: string) => { store.delete(key); }),
  };
});

import { fetchHealthKitData, fetchHealthKitWorkouts, syncHealthKitToServer, RESYNC_DAYS } from '../healthkit';

function localMidnight(daysAgo: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(0, 0, 0, 0);
  return d;
}

function localDateString(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

beforeEach(() => {
  (Platform as unknown as { OS: string }).OS = 'ios';
  jest.clearAllMocks();
  // Anything not explicitly configured by a test just reports "no data" —
  // callback(err, empty/null) — rather than leaving the mock uncalled.
  mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) => cb(null, []));
  mockHealthKit.getActiveEnergyBurned.mockImplementation((_o, cb) => cb(null, []));
  mockHealthKit.getHeartRateSamples.mockImplementation((_o, cb) => cb(null, []));
  mockHealthKit.getSleepSamples.mockImplementation((_o, cb) => cb(null, []));
  mockHealthKit.getLatestWeight.mockImplementation((_o, cb) => cb(null, null));
  mockHealthKit.getLatestBodyFatPercentage.mockImplementation((_o, cb) => cb(null, null));
  mockHealthKit.getSamples.mockImplementation((_o, cb) => cb(null, []));
});

describe('fetchHealthKitData — request contract sent to native', () => {
  it('anchors startDate to local midnight, not "now minus N days"', async () => {
    // The regression this guards: react-native-health's period-bucketed
    // query anchors HealthKit's day buckets to `startDate` itself, time of
    // day included — it never zeros the anchor's hour/minute. A startDate
    // left at "now" (e.g. 7:48pm) makes every bucket span 7:48pm-to-7:48pm
    // instead of midnight-to-midnight, and the newest bucket — "today" —
    // starts at the exact instant of the query, so it's always empty.
    await fetchHealthKitData(7);

    for (const fn of [mockHealthKit.getDailyStepCountSamples, mockHealthKit.getActiveEnergyBurned]) {
      expect(fn).toHaveBeenCalledTimes(1);
      const options = fn.mock.calls[0][0];
      const sentStart = new Date(options.startDate);
      expect(sentStart.getHours()).toBe(0);
      expect(sentStart.getMinutes()).toBe(0);
      expect(sentStart.getSeconds()).toBe(0);
      expect(sentStart.getTime()).toBe(localMidnight(7).getTime());
    }
  });

  it('requests 24h buckets, not the native default of hourly', async () => {
    // Without period=24*60, react-native-health defaults to 60 (hourly
    // buckets), and the max-based multi-source dedup below would then keep
    // only the single highest-burning hour of the day instead of the
    // day's total — a real ~180 kcal day reporting as ~40.
    await fetchHealthKitData(7);

    expect(mockHealthKit.getDailyStepCountSamples.mock.calls[0][0].period).toBe(24 * 60);
    expect(mockHealthKit.getActiveEnergyBurned.mock.calls[0][0].period).toBe(24 * 60);
  });
});

describe('fetchHealthKitData — today\'s partial-day bucket', () => {
  it('surfaces a bucket dated today with data through "now", not just completed days', async () => {
    const today = localDateString(new Date());
    mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) =>
      cb(null, [{ startDate: new Date().toISOString(), value: 3482 }]),
    );
    mockHealthKit.getActiveEnergyBurned.mockImplementation((_o, cb) =>
      cb(null, [{ startDate: new Date().toISOString(), value: 351 }]),
    );

    const result = await fetchHealthKitData(7);
    const todayRow = result.find((d) => d.date === today);

    expect(todayRow).toBeDefined();
    expect(todayRow!.steps).toBe(3482);
    expect(todayRow!.activeCalories).toBe(351);
  });
});

describe('fetchHealthKitData — multi-source dedup', () => {
  it('takes the max across sources for the same day, not the sum', async () => {
    // Phone and Watch can both report a same-day cumulative total as a
    // separate row for the same date. Each is already a full-day figure,
    // not a disjoint slice, so summing them double-counts — e.g. a real
    // 7,388-step day would report as 12,912.
    const day = localDateString(localMidnight(1));
    mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) =>
      cb(null, [
        { startDate: localMidnight(1).toISOString(), value: 7388 },
        { startDate: localMidnight(1).toISOString(), value: 7200 }, // Watch's slightly-behind total
      ]),
    );

    const result = await fetchHealthKitData(7);
    expect(result.find((d) => d.date === day)!.steps).toBe(7388);
  });
});

describe('fetchHealthKitData — sleep', () => {
  it('sums only asleep time (excludes INBED and AWAKE) and buckets to the wake-up day', async () => {
    // A 10:45pm-6:15am session (7.5hr in bed) with a 12am-12:10am awake
    // blip and a legacy single-stage ASLEEP sample. Real duration asleep:
    // 7.5hr - 10min awake = 7hr20 = 7.33hr, attributed to the wake day.
    const bedtime = localMidnight(1);
    bedtime.setHours(22, 45, 0, 0);
    const wake = localMidnight(0);
    wake.setHours(6, 15, 0, 0);
    const awakeStart = localMidnight(0);
    awakeStart.setHours(0, 0, 0, 0);
    const awakeEnd = localMidnight(0);
    awakeEnd.setHours(0, 10, 0, 0);
    const wakeDay = localDateString(wake);

    mockHealthKit.getSleepSamples.mockImplementation((_o, cb) =>
      cb(null, [
        { startDate: bedtime.toISOString(), endDate: wake.toISOString(), value: 'INBED' },
        { startDate: bedtime.toISOString(), endDate: awakeStart.toISOString(), value: 'ASLEEP' },
        { startDate: awakeStart.toISOString(), endDate: awakeEnd.toISOString(), value: 'AWAKE' },
        { startDate: awakeEnd.toISOString(), endDate: wake.toISOString(), value: 'ASLEEP' },
      ]),
    );

    const result = await fetchHealthKitData(7);
    const row = result.find((d) => d.date === wakeDay);

    expect(row).toBeDefined();
    expect(row!.sleepHours).toBeCloseTo(7.33, 1);
  });

  it('counts watchOS 9+ sleep stages (CORE/DEEP/REM) as asleep time', async () => {
    const start = localMidnight(0);
    start.setHours(1, 0, 0, 0);
    const end = localMidnight(0);
    end.setHours(4, 0, 0, 0); // 3hr across three 1hr stages
    const day = localDateString(end);

    mockHealthKit.getSleepSamples.mockImplementation((_o, cb) =>
      cb(null, [
        { startDate: start.toISOString(), endDate: new Date(start.getTime() + 3600000).toISOString(), value: 'CORE' },
        { startDate: new Date(start.getTime() + 3600000).toISOString(), endDate: new Date(start.getTime() + 7200000).toISOString(), value: 'DEEP' },
        { startDate: new Date(start.getTime() + 7200000).toISOString(), endDate: end.toISOString(), value: 'REM' },
      ]),
    );

    const result = await fetchHealthKitData(7);
    expect(result.find((d) => d.date === day)!.sleepHours).toBeCloseTo(3, 1);
  });
});

describe('sleep across midnight', () => {
  const at = (daysAgo: number, hour: number, minute = 0) => {
    const d = localMidnight(daysAgo);
    d.setHours(hour, minute);
    return d.toISOString();
  };
  const dateAgo = (daysAgo: number) => localDateString(localMidnight(daysAgo));
  const stage = (startDate: string, endDate: string, value = 'CORE') => ({ startDate, endDate, value });
  const serve = (samples: ReturnType<typeof stage>[]) =>
    mockHealthKit.getSleepSamples.mockImplementation((_o, cb) => cb(null, samples));
  const sleepByDate = async () =>
    Object.fromEntries((await fetchHealthKitData(7)).map((d) => [d.date, d.sleepHours]));
  // 10pm-6am in stages, two of which finish before midnight. 7.5 hours asleep.
  const watchNight = (wakeDaysAgo: number) => [
    stage(at(wakeDaysAgo + 1, 22), at(wakeDaysAgo + 1, 23)),
    stage(at(wakeDaysAgo + 1, 23), at(wakeDaysAgo + 1, 23, 45), 'DEEP'),
    stage(at(wakeDaysAgo + 1, 23, 45), at(wakeDaysAgo, 0, 15), 'AWAKE'),
    stage(at(wakeDaysAgo, 0, 15), at(wakeDaysAgo, 3), 'REM'),
    stage(at(wakeDaysAgo, 3), at(wakeDaysAgo, 6)),
  ];

  it('counts every stage toward the wake-up day, on consecutive nights', async () => {
    serve([...watchNight(3), ...watchNight(2)]);
    expect(await sleepByDate()).toEqual({ [dateAgo(4)]: 0, [dateAgo(3)]: 7.5, [dateAgo(2)]: 7.5 });
  });

  it('does not depend on the order samples arrive in', async () => {
    serve(watchNight(2).reverse());
    expect((await sleepByDate())[dateAgo(2)]).toBe(7.5);
  });

  it('a sleep that starts after, or ends before, midnight stays on its day', async () => {
    serve([stage(at(3, 1), at(3, 8)), stage(at(2, 14), at(2, 22))]);
    expect(await sleepByDate()).toEqual({ [dateAgo(3)]: 7, [dateAgo(2)]: 8 });
  });

  it('an afternoon nap counts toward its own day, not the night after it', async () => {
    serve([...watchNight(3), stage(at(3, 14), at(3, 15)), ...watchNight(2)]);
    const days = await sleepByDate();
    expect(days[dateAgo(3)]).toBe(8.5);
    expect(days[dateAgo(2)]).toBe(7.5);
  });

  it('a break of 3 hours is the same sleep; a longer one starts another', async () => {
    serve([stage(at(3, 21), at(3, 23)), stage(at(2, 2), at(2, 6))]);
    expect(await sleepByDate()).toEqual({ [dateAgo(3)]: 0, [dateAgo(2)]: 6 });
    serve([stage(at(3, 21), at(3, 23)), stage(at(2, 2, 1), at(2, 6, 1))]);
    expect(await sleepByDate()).toEqual({ [dateAgo(3)]: 2, [dateAgo(2)]: 4 });
  });

  it('clears early stages saved on a day without its own sleep, but not a day Health has no sleep for', async () => {
    serve(watchNight(2));
    mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) =>
      cb(null, [5, 3, 2].map((n) => ({ startDate: localMidnight(n).toISOString(), value: 5000 }))),
    );
    const syncActivity = jest.fn().mockResolvedValue(undefined);
    await syncHealthKitToServer(syncActivity, jest.fn(), 7);

    const sent = Object.fromEntries(syncActivity.mock.calls.map(([d]) => [d.date, d.sleepHours]));
    expect(sent).toEqual({ [dateAgo(5)]: undefined, [dateAgo(3)]: null, [dateAgo(2)]: 7.5 });
  });

  it('does not save a zero-activity row just to clear sleep', async () => {
    serve(watchNight(2));
    const syncActivity = jest.fn().mockResolvedValue(undefined);
    await syncHealthKitToServer(syncActivity, jest.fn(), 7);
    expect(syncActivity.mock.calls.map(([d]) => d.date)).toEqual([dateAgo(2)]);
  });
});

describe('sync window', () => {
  const startOf = (fn: jest.Mock) => new Date(fn.mock.calls[0][0].startDate).getTime();

  it.each([[undefined, 7], [RESYNC_DAYS, 60]])('days=%p reads %i days from local midnight, plus one for sleep', async (days, expected) => {
    await syncHealthKitToServer(jest.fn(), jest.fn(), days);
    for (const fn of [mockHealthKit.getDailyStepCountSamples, mockHealthKit.getActiveEnergyBurned, mockHealthKit.getHeartRateSamples]) {
      expect(startOf(fn)).toBe(localMidnight(expected as number).getTime());
    }
    expect(startOf(mockHealthKit.getSleepSamples)).toBe(localMidnight((expected as number) + 1).getTime());
  });

  it('a re-sync saves every day, reports progress, and carries on past a failed day', async () => {
    mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) =>
      cb(null, Array.from({ length: 61 }, (_, n) => ({ startDate: localMidnight(n).toISOString(), value: 5000 }))),
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = localDateString(localMidnight(30));
    const syncActivity = jest.fn(async (d: { date: string }) => { if (d.date === failing) throw new Error('offline'); });
    const onProgress = jest.fn();

    const result = await syncHealthKitToServer(syncActivity, jest.fn(), RESYNC_DAYS, onProgress);
    warn.mockRestore();

    expect(syncActivity).toHaveBeenCalledTimes(61);
    expect(syncActivity.mock.calls[0][0].date).toBe(localDateString(localMidnight(60)));
    expect(result).toEqual({ synced: 60, errors: 1, hasData: true });
    expect(onProgress.mock.calls).toEqual(Array.from({ length: 61 }, (_, i) => [i, 61]));
  });
});

describe('oldest day of the range', () => {
  const at = (daysAgo: number, hour: number) => {
    const d = localMidnight(daysAgo);
    d.setHours(hour);
    return d.toISOString();
  };
  const dateAgo = (daysAgo: number) => localDateString(localMidnight(daysAgo));
  // Asleep 10pm-6am, waking `daysAgo` days ago.
  const night = (daysAgo: number) => ({ startDate: at(daysAgo + 1, 22), endDate: at(daysAgo, 6), value: 'ASLEEP' });
  const hoursOf = (s: { startDate: string; endDate: string }) =>
    Math.round((Date.parse(s.endDate) - Date.parse(s.startDate)) / 360000) / 10;
  // Same rule as the native query (HKQueryOptionStrictStartDate): only samples
  // that *start* inside the requested range come back.
  const serveSleep = (samples: { startDate: string; endDate: string; value: string }[]) =>
    mockHealthKit.getSleepSamples.mockImplementation((o, cb) =>
      cb(null, samples.filter((s) => s.startDate >= o.startDate && s.startDate < o.endDate)),
    );

  it.each([1, 7, 30])('%i-day range: the oldest night is complete, and earlier days are dropped', async (days) => {
    // A nap on the extra day: read, but not that day's full sleep.
    const nap = { startDate: at(days + 1, 13), endDate: at(days + 1, 14), value: 'ASLEEP' };
    serveSleep([night(days + 1), nap, night(days), night(days - 1)]);

    const result = await fetchHealthKitData(days);

    expect(result.map((d) => [d.date, d.sleepHours])).toEqual([
      [dateAgo(days), hoursOf(night(days))],
      [dateAgo(days - 1), hoursOf(night(days - 1))],
    ]);
  });

  it('never re-saves a night shorter as it ages out of the range', async () => {
    // Two parts, so a cut-off read would still return (and save) the second.
    const beforeWaking = { startDate: at(8, 22), endDate: at(7, 3), value: 'ASLEEP' };
    const afterWaking = { startDate: at(7, 4), endDate: at(7, 7), value: 'ASLEEP' };
    serveSleep([beforeWaking, afterWaking]);
    const saved: (number | null | undefined)[] = [];
    const syncActivity = async (d: { sleepHours?: number | null }) => { saved.push(d.sleepHours); };

    for (const days of [8, 7, 6]) await syncHealthKitToServer(syncActivity, jest.fn(), days);

    // In range twice, saved in full both times; then out of range, untouched.
    const full = Math.round((hoursOf(beforeWaking) + hoursOf(afterWaking)) * 10) / 10;
    expect(saved).toEqual([full, full]);
  });

  it('a weigh-in older than the range syncs without zeroing that day\'s activity', async () => {
    mockHealthKit.getLatestWeight.mockImplementation((_o, cb) =>
      cb(null, { value: 259.6, startDate: at(20, 8) }),
    );
    const syncActivity = jest.fn().mockResolvedValue(undefined);
    const syncWeight = jest.fn().mockResolvedValue(undefined);

    await syncHealthKitToServer(syncActivity, syncWeight, 7);

    expect(syncActivity).not.toHaveBeenCalled();
    expect(syncWeight).toHaveBeenCalledWith({ date: dateAgo(20), weightLbs: 259.6 });
  });
});

describe('fetchHealthKitData — weight and body fat', () => {
  it('only attaches bodyFatPercent to the day it was actually measured on', async () => {
    const weightDay = localMidnight(0);
    const bodyFatDay = localMidnight(2);

    mockHealthKit.getLatestWeight.mockImplementation((_o, cb) =>
      cb(null, { value: 259.6, startDate: weightDay.toISOString() }),
    );
    mockHealthKit.getLatestBodyFatPercentage.mockImplementation((_o, cb) =>
      cb(null, { value: 24.1, startDate: bodyFatDay.toISOString() }),
    );

    const result = await fetchHealthKitData(7);
    const weightRow = result.find((d) => d.date === localDateString(weightDay));
    const bodyFatRow = result.find((d) => d.date === localDateString(bodyFatDay));

    expect(weightRow!.weight).toBe(259.6);
    expect(weightRow!.bodyFatPercent).toBeNull(); // no body-fat reading *that* day
    expect(bodyFatRow!.bodyFatPercent).toBe(24.1);
  });
});

describe('syncHealthKitToServer', () => {
  it('only syncs weight on days a weight reading exists, and includes sleep/HR only when present', async () => {
    const day = localMidnight(0);
    mockHealthKit.getLatestWeight.mockImplementation((_o, cb) =>
      cb(null, { value: 259.6, startDate: day.toISOString() }),
    );
    mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) =>
      cb(null, [{ startDate: day.toISOString(), value: 5000 }]),
    );

    const syncActivity = jest.fn().mockResolvedValue(undefined);
    const syncWeight = jest.fn().mockResolvedValue(undefined);

    await syncHealthKitToServer(syncActivity, syncWeight, 7);

    const todayCall = syncActivity.mock.calls.find((c) => c[0].date === localDateString(day))![0];
    expect(todayCall.steps).toBe(5000);
    expect(todayCall.restingHeartRate).toBeUndefined();
    expect(todayCall.sleepHours).toBeUndefined();
    expect(syncWeight).toHaveBeenCalledWith(expect.objectContaining({ weightLbs: 259.6 }));
  });

  it('reports hasData: false when Health genuinely returns nothing (permission or empty)', async () => {
    const syncActivity = jest.fn().mockResolvedValue(undefined);
    const syncWeight = jest.fn().mockResolvedValue(undefined);

    const result = await syncHealthKitToServer(syncActivity, syncWeight, 7);

    expect(result.hasData).toBe(false);
  });
});

describe('fetchHealthKitWorkouts — off-plan exercise import', () => {
  it('maps workout names to activity types and derives duration from start/end', async () => {
    const start = localMidnight(0);
    start.setHours(7, 0, 0, 0);
    const end = new Date(start.getTime() + 45 * 60000);
    mockHealthKit.getSamples.mockImplementation((_o, cb) =>
      cb(null, [{ activityName: 'Swimming', startDate: start.toISOString(), endDate: end.toISOString(), calories: 400 }]),
    );

    const result = await fetchHealthKitWorkouts(7);

    expect(mockHealthKit.getSamples.mock.calls[0][0].type).toBe('Workout');
    expect(result).toEqual([{
      date: localDateString(start),
      type: 'swim',
      durationMin: 45,
      source: 'healthkit',
      startedAt: start.toISOString(),
      externalId: `hk:${start.toISOString()}:Swimming`,
    }]);
    // Calories are never imported: the deficit already counts active energy.
    expect(result[0]).not.toHaveProperty('calories');
  });

  it('a denied Workout permission resolves empty instead of failing the sync', async () => {
    mockHealthKit.getSamples.mockImplementation((_o, cb) => cb('permission denied', null));
    await expect(fetchHealthKitWorkouts(7)).resolves.toEqual([]);
  });

  it('sync passes workouts to syncWorkouts; its failure counts but does not block days', async () => {
    const start = localMidnight(0);
    start.setHours(18, 0, 0, 0);
    mockHealthKit.getSamples.mockImplementation((_o, cb) =>
      cb(null, [{
        activityName: 'Running',
        startDate: start.toISOString(),
        endDate: new Date(start.getTime() + 30 * 60000).toISOString(),
      }]),
    );
    mockHealthKit.getDailyStepCountSamples.mockImplementation((_o, cb) =>
      cb(null, [{ startDate: localMidnight(0).toISOString(), value: 5000 }]),
    );
    const syncActivity = jest.fn().mockResolvedValue(undefined);
    const syncWorkouts = jest.fn().mockRejectedValue(new Error('server down'));

    const result = await syncHealthKitToServer(
      syncActivity, jest.fn().mockResolvedValue(undefined), 7, undefined, { syncWorkouts },
    );

    expect(syncActivity).toHaveBeenCalled();
    expect(syncWorkouts).toHaveBeenCalledWith([
      expect.objectContaining({ type: 'run', durationMin: 30, source: 'healthkit' }),
    ]);
    expect(result.errors).toBe(1);
  });
});
