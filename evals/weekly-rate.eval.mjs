// Goal pace: "9.2 lb a week" was really 9.2 lb over many weeks, sign dropped.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const utils = await loadApp('packages/core/src/utils.ts');

function weeklyRate(entries) {
  assert.equal(typeof utils.weeklyRate, 'function', `weeklyRate() does not exist in ${TARGET}`);
  return utils.weeklyRate(entries);
}

// Weigh-ins given as [days after Oct 1 2026, lb]. The range crosses the
// Nov 1 US clock change.
const weighIns = (...points) => points.map(([day, weightLbs]) => ({
  date: new Date(Date.UTC(2026, 9, 1 + day)).toISOString().slice(0, 10),
  weightLbs,
}));

const near = (actual, expected) => {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < 1e-6, `expected ${expected}, got ${actual}`);
};

describe(`weeklyRate [${TARGET}]`, () => {
  it('sparse weigh-ins: 9.2 lb lost over 70 days is -0.9 lb/week, not 9.2', () => {
    const rate = weeklyRate(weighIns([0, 270.2], [21, 267], [45, 264.5], [70, 261]));
    near(rate, -0.92);
    assert.equal(rate.toFixed(1), '-0.9');
  });

  it('a gain stays positive', () => {
    near(weeklyRate(weighIns([0, 180], [14, 183])), 1.5);
  });

  it('returns null when weigh-ins span under 7 days', () => {
    assert.equal(weeklyRate(weighIns([0, 261], [6, 258])), null);
  });

  it('returns a rate at exactly 7 days', () => {
    near(weeklyRate(weighIns([0, 261], [7, 259.5])), -1.5);
  });

  it('returns null with no weigh-ins or only one', () => {
    assert.equal(weeklyRate([]), null);
    assert.equal(weeklyRate(weighIns([0, 261])), null);
  });

  it('daily weigh-ins: measures the most recent week, not the whole history', () => {
    // 1 lb/day for 23 days, then 0.2 lb/day for the last 7.
    const daily = Array.from({ length: 31 }, (_, day) =>
      [day, day <= 23 ? 290 - day : 267 - (day - 23) * 0.2]);
    near(weeklyRate(weighIns(...daily)), -1.4);
  });

  it('handles newest-first input without reordering the caller\'s array', () => {
    const entries = weighIns([70, 261], [45, 264.5], [0, 270.2]);
    const before = structuredClone(entries);
    near(weeklyRate(entries), -0.92);
    assert.deepEqual(entries, before);
  });
});

describe(`screens use weeklyRate (static) [${TARGET}]`, () => {
  for (const screen of ['SettingsScreen', 'DashboardScreen', 'AnalyticsScreen']) {
    it(`${screen} calls the shared helper and has no entry-count weight math`, () => {
      const source = readSource(`fittrack-mobile/src/screens/${screen}.tsx`);
      assert.ok(/import \{[^}]*\bweeklyRate\b[^}]*\} from '@fittrack\/core'/.test(source), 'weeklyRate is not imported');
      assert.ok(/\bweeklyRate\(\w+\)/.test(source), 'weeklyRate is never called');
      assert.ok(!/length - 8\)\]\.weightLbs/.test(source), 'still treats 7 entries as a week');
    });
  }
});
