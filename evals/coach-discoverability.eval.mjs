// Coach discoverability (item 28): Dec 2026 user study — two users couldn't
// find the coach behind an unlabeled sparkle bubble. Build 40 added a Coach
// tab + labeled orange "Ask Coach" pill; Bharath then reverted the tab
// (six slots threw off the bar's symmetry), so the pill + Today card carry
// discoverability and Coach is a root-stack page again. coach_entry_tapped
// {source} stays on every entry point ('tab' kept in the enum for history).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource } from './lib/source.mjs';

const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');
const nav = readSource('fittrack-mobile/src/navigation/AppNavigator.tsx');
const ui = readSource('fittrack-mobile/src/components/ui.tsx');
const chat = readSource('fittrack-mobile/src/screens/ChatScreen.tsx');
const dashboard = readSource('fittrack-mobile/src/screens/DashboardScreen.tsx');
const nutrition = readSource('fittrack-mobile/src/screens/NutritionScreen.tsx');
const workouts = readSource('fittrack-mobile/src/screens/WorkoutsScreen.tsx');
const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
const goalPace = readSource('fittrack-mobile/src/screens/GoalPaceScreen.tsx');
const coachMode = readSource('fittrack-mobile/src/screens/CoachModeScreen.tsx');
const colors = readSource('fittrack-mobile/src/theme/colors.ts');

describe('five-tab bar, Coach as root-stack page', () => {
  it('tab bar has five slots in order, Log FAB centered, no Coach tab', () => {
    const names = [...nav.matchAll(/<Tab\.Screen\s+name="(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(names, ['Today', 'Train', 'Log', 'Food', 'Progress']);
    assert.equal(names.indexOf('Log'), 2, 'Log FAB must be the center slot');
    assert.match(nav, /LogFabButton/);
    assert.doesNotMatch(nav, /<Tab\.Screen\s+name="Coach"/);
  });

  it('Coach is a root-stack page rendering ChatScreen', () => {
    assert.match(nav, /<RootStack\.Screen name="Coach" component=\{ChatScreen\} \/>/);
  });

  it('chat screen has a back button (pushed page) and keeps new-conversation', () => {
    assert.match(chat, /accessibilityLabel="Back"/);
    assert.match(chat, /onPress=\{\(\) => navigation\.goBack\(\)\}/);
    assert.match(chat, /accessibilityLabel="New conversation"/);
    assert.match(chat, /Your coach/);
  });
});

describe('Ask Coach pill', () => {
  it('is labeled, orange, glowing, and accessible', () => {
    assert.match(ui, /Ask Coach/);
    assert.match(ui, /accessibilityLabel="Ask Coach"/);
    assert.match(ui, /accessibilityRole="button"/);
    // Solid signal fill + signal-colored glow shadow + halo = backlit.
    assert.match(ui, /backgroundColor: colors\.signal, shadowColor: colors\.signal/);
    assert.match(ui, /halo/);
    assert.match(ui, /color: colors\.signalForeground/);
  });

  it('pill is mounted on Today, Food and Train', () => {
    for (const [name, src] of [['Dashboard', dashboard], ['Nutrition', nutrition], ['Workouts', workouts]]) {
      assert.match(src, /<CoachBubble /, `${name} is missing the Ask Coach pill`);
    }
  });

  it('pulses only first-ever show, persisted, respecting Reduce Motion', () => {
    assert.match(ui, /coach_pill_seen/);
    assert.match(ui, /getValue\(COACH_PILL_SEEN_KEY\)/);
    assert.match(ui, /saveValue\(COACH_PILL_SEEN_KEY, 'true'\)/);
    assert.match(ui, /isReduceMotionEnabled/);
    // Seen flag is written before the animation starts, so a crash/remount
    // mid-pulse can't make it pulse again next launch.
    assert.ok(ui.indexOf("saveValue(COACH_PILL_SEEN_KEY") < ui.indexOf('Animated.sequence'));
  });

  it('dark signal/foreground contrast is strong (shipped theme)', () => {
    const dark = colors.slice(colors.indexOf('dark:'));
    const signal = dark.match(/signal: '(#[0-9A-Fa-f]{6})'/)[1];
    const fg = dark.match(/signalForeground: '(#[0-9A-Fa-f]{6})'/)[1];
    const lum = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (Math.max(lum(signal), lum(fg)) + 0.05) / (Math.min(lum(signal), lum(fg)) + 0.05);
    assert.ok(ratio >= 4.5, `contrast ${ratio.toFixed(2)} < 4.5`);
  });
});

describe('entry points + analytics', () => {
  it('every entry navigates to the root-stack Coach page and tracks its source', () => {
    // No tab entry any more; 'tab' survives only in the analytics enum.
    assert.doesNotMatch(nav, /source: 'tab'/);
    assert.match(dashboard, /source: 'today_card' \}\);\s+navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
    assert.match(dashboard, /source: 'bubble' \}\); navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
    assert.match(nutrition, /source: 'bubble' \}\); navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
    // Workouts sits inside the Train stack: parent is the tab bar, its
    // parent is the root stack that owns Coach.
    assert.match(workouts, /source: 'bubble' \}\); navigation\.getParent\(\)\?\.getParent\(\)\?\.navigate\('Coach'\)/);
    assert.match(settings, /source: 'settings' \}\); navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
    assert.match(goalPace, /source: 'goal_pace' \}\); navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
    assert.match(coachMode, /source: 'settings' \}\); navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
  });

  it('Today card invites asking anything', () => {
    assert.match(dashboard, /Ask your coach anything/);
  });

  it('sanitizer allows the four live sources plus retired tab, drops anything else', () => {
    for (const source of ['tab', 'bubble', 'today_card', 'settings', 'goal_pace']) {
      assert.deepEqual(
        analytics.sanitizeAnalyticsProps('coach_entry_tapped', { source, email: 'a@b.c' }),
        { source },
      );
    }
    assert.deepEqual(analytics.sanitizeAnalyticsProps('coach_entry_tapped', { source: 'push' }), {});
    assert.deepEqual(analytics.sanitizeAnalyticsProps('coach_entry_tapped', {}), {});
  });

  it('docs list the event', () => {
    assert.match(readSource('docs/analytics.md'), /coach_entry_tapped/);
  });
});
