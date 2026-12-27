// Coach discoverability (item 28): Dec 2026 user study — two users couldn't
// find the coach behind an unlabeled sparkle bubble. Fix: Coach tab back in
// the bar, labeled orange "Ask Coach" pill with glow + pulse-once, Today
// card copy, and coach_entry_tapped {source} on every entry point.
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

describe('coach tab', () => {
  it('tab bar has all six slots in order, Log FAB kept', () => {
    const names = [...nav.matchAll(/<Tab\.Screen\s+name="(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(names, ['Today', 'Train', 'Log', 'Coach', 'Food', 'Progress']);
    assert.match(nav, /LogFabButton/);
  });

  it('Coach tab renders ChatScreen with sparkle icon, label and a11y label', () => {
    const coachTab = nav.slice(nav.indexOf('name="Coach"'), nav.indexOf('name="Food"'));
    assert.match(coachTab, /component=\{ChatScreen\}/);
    assert.match(coachTab, /<Sparkles size=\{21\}/);
    assert.match(coachTab, /label="Coach"/);
    assert.match(coachTab, /tabBarAccessibilityLabel: 'Coach'/);
  });

  it('no root-stack Coach page remains to shadow the tab', () => {
    assert.doesNotMatch(nav, /RootStack\.Screen name="Coach"/);
  });

  it('chat screen has no back button (tab root) but keeps new-conversation', () => {
    assert.doesNotMatch(chat, /accessibilityLabel="Back"/);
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
  it('every entry navigates to the Coach tab and tracks its source', () => {
    assert.match(nav, /tabPress: \(\) => track\('coach_entry_tapped', \{ source: 'tab' \}\)/);
    assert.match(dashboard, /source: 'today_card' \}\); navigation\.navigate\('Coach'\)/);
    assert.match(dashboard, /source: 'bubble' \}\); navigation\.navigate\('Coach'\)/);
    assert.match(nutrition, /source: 'bubble' \}\); navigation\.navigate\('Coach'\)/);
    assert.match(workouts, /source: 'bubble' \}\); navigation\.getParent\(\)\?\.navigate\('Coach'\)/);
    assert.match(settings, /source: 'settings' \}\); navigation\.getParent\(\)\?\.navigate\('MainTabs', \{ screen: 'Coach' \}\)/);
    assert.match(goalPace, /source: 'goal_pace' \}\); navigation\.getParent\(\)\?\.navigate\('MainTabs', \{ screen: 'Coach' \}\)/);
    assert.match(coachMode, /source: 'settings' \}\); navigation\.getParent\(\)\?\.navigate\('MainTabs', \{ screen: 'Coach' \}\)/);
  });

  it('Today card invites asking anything', () => {
    assert.match(dashboard, /Ask your coach anything/);
  });

  it('sanitizer allows only the five sources, drops anything else', () => {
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
