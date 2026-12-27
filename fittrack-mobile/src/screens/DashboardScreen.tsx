import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  ActivityIndicator, RefreshControl, Alert, StyleSheet, Dimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { ArrowRight, Sparkles, Settings, TrendingUp, ChevronRight } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { useAuth } from '../hooks/useAuth';
import { useAvatar } from '../hooks/useAvatar';
import { Fonts } from '../theme/fonts';
import { Avatar } from '../components/Avatar';
import { Ring, Sparkline, SectionLabel, CoachBubble } from '../components/ui';
import { HeroVisual } from '../components/HeroVisual';
import { CalorieDeficitCard } from '../components/CalorieDeficitCard';
import * as api from '../services/api';
import { track } from '../services/analytics';
import { getLastHealthSyncDate } from '../services/healthkit';
import { FinishSetupPrompt } from '../components/FinishSetupPrompt';
import { useFinishSetup } from '../hooks/useFinishSetup';
import { analyzeActivity, shouldSuggestRestDay } from '@fittrack/core/src/algorithms/activity-analyzer';
import {
  calculateAdaptiveAdjustment, macroTargetsOrNull, roundTo, shiftDate,
  shouldShowSetupPrompt, weeklyRate,
} from '@fittrack/core';
import type {
  WorkoutSession, WeightEntry, DailyActivity, FoodLogEntry, MacroTargets,
  ProfilePresence, UserProfile,
} from '@fittrack/core';

// Mirrors the day-count baked into each split's label elsewhere (Settings'
// SPLIT_LABEL, workout-generator's getWorkoutSplitDescription) — used only
// to gauge weekly workout pace for the evening nudge below, not to render.
const SPLIT_DAYS_PER_WEEK: Record<string, number> = {
  ppl: 6, upper_lower: 4, full_body: 3, bro_split: 5,
};

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Morning';
  if (hour < 17) return 'Afternoon';
  return 'Evening';
}

function toDateString(d?: Date): string {
  const dt = d ?? new Date();
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function DashboardScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const { refresh: refreshAvatar } = useAvatar();
  const finishSetup = useFinishSetup();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [workouts, setWorkouts] = useState<WorkoutSession[]>([]);
  // No profile yet (skipped setup) means no targets at all — null, never
  // 0/0 rings with an "on track" verdict computed from nothing.
  const [profilePresence, setProfilePresence] = useState<ProfilePresence>('unknown');
  const [targets, setTargets] = useState<MacroTargets | null>(null);
  const [todayEaten, setTodayEaten] = useState({ calories: 0, protein: 0 });
  const [weights, setWeights] = useState<WeightEntry[]>([]);
  const [todaySteps, setTodaySteps] = useState(0);
  const [insights, setInsights] = useState<string[]>([]);
  const [deficitData, setDeficitData] = useState<{
    profile: UserProfile | undefined; foodLogs: FoodLogEntry[]; activities: DailyActivity[]; healthSyncedOn: string | null;
  }>({ profile: undefined, foodLogs: [], activities: [], healthSyncedOn: null });
  const [restDaySuggested, setRestDaySuggested] = useState(false);

  const loadDashboard = useCallback(async () => {
    try {
      const today = toDateString();
      const [profileState, w, weightEntries, activities, foodLogs, healthSyncedOn] = await Promise.all([
        api.getUserProfileState(),
        api.getRecentWorkouts(20),
        api.getWeightEntries(30),
        api.getDailyActivities(14),
        api.getFoodLogByDateRange(shiftDate(today, -7), today),
        getLastHealthSyncDate(),
      ]);
      const profile = profileState.profile;

      setWorkouts(w);
      setWeights(weightEntries);
      setDeficitData({ profile, foodLogs, activities, healthSyncedOn });
      setProfilePresence(profileState.presence);

      const todayActivity = activities.find((a: DailyActivity) => a.date === toDateString());
      setTodaySteps(todayActivity?.steps ?? 0);

      // What was eaten shows with or without a profile; targets only
      // exist with one (the same macroTargetsOrNull Food uses, so the
      // two tabs can never disagree or invent numbers).
      const macros = macroTargetsOrNull(profile);
      const eaten = foodLogs
        .filter((f) => f.date === today)
        .reduce(
          (acc, e) => ({ calories: acc.calories + e.calories, protein: acc.protein + e.protein }),
          { calories: 0, protein: 0 },
        );
      setTargets(macros);
      setTodayEaten(eaten);

      if (profile && macros) {

        const insightsList: string[] = [];
        const activityInsight = analyzeActivity(activities);
        const hour = new Date().getHours();

        const adj = calculateAdaptiveAdjustment(profile, weightEntries, toDateString());
        if (adj.shouldAdjust) insightsList.push(`${adj.reason} You can apply this from your profile.`);

        // Evening "how far behind today" comparison. Steps, weekly workout
        // pace, and protein are all the same kind of signal — you're short
        // of a target right now — so instead of a fixed code-order priority
        // (which always favored whichever check happened to run first),
        // score each by how far behind it actually is and lead with the
        // worst one. A day where you're miles behind on steps but fine on
        // protein should say so, and vice versa.
        if (hour >= 17) {
          const stepTarget = profile.stepTarget ?? 10000;
          const todaySteps = todayActivity?.steps ?? 0;
          const stepsSeverity = Math.max(0, (stepTarget - todaySteps) / stepTarget);

          const startOfWeek = new Date();
          startOfWeek.setHours(0, 0, 0, 0);
          startOfWeek.setDate(startOfWeek.getDate() - ((startOfWeek.getDay() + 6) % 7));
          const dayIndex = (new Date().getDay() + 6) % 7; // Monday = 0 .. Sunday = 6
          const completedThisCalendarWeek = w.filter((s) => s.completed && new Date(s.date) >= startOfWeek);
          const workedOutToday = w.some((s) => s.completed && s.date === toDateString());
          const daysPerWeekGoal = SPLIT_DAYS_PER_WEEK[profile.preferredSplit] ?? 4;
          const expectedByToday = Math.round((daysPerWeekGoal * (dayIndex + 1)) / 7);
          const workoutSeverity = workedOutToday
            ? 0
            : Math.max(0, (expectedByToday - completedThisCalendarWeek.length) / Math.max(expectedByToday, 1));

          const proteinSeverity = Math.max(0, (macros.protein - eaten.protein) / macros.protein);

          const candidates = [
            {
              severity: stepsSeverity,
              qualifies: stepsSeverity > 0.2,
              text: `${(stepTarget - todaySteps).toLocaleString()} steps to go tonight — a walk closes the gap.`,
            },
            {
              severity: workoutSeverity,
              qualifies: workoutSeverity > 0,
              text: `${completedThisCalendarWeek.length}/${daysPerWeekGoal} workouts this week — a session tonight keeps you on pace.`,
            },
            {
              severity: proteinSeverity,
              qualifies: proteinSeverity > 0.3,
              text: `Only ${Math.round(eaten.protein)}g protein logged. You need ${Math.round(macros.protein - eaten.protein)}g more today.`,
            },
          ]
            .filter((c) => c.qualifies)
            .sort((a, b) => b.severity - a.severity);

          candidates.slice(0, 2).forEach((c) => insightsList.push(c.text));
        }

        if (activityInsight.averageSteps > 0 && activityInsight.category === 'sedentary') {
          insightsList.push('Step count low. Try a 15-min walk after meals.');
        }

        const completedThisWeek = w.filter((s) => {
          const d = new Date(s.date);
          const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
          return s.completed && d >= weekAgo;
        });

        const restSuggestion = shouldSuggestRestDay(activities, completedThisWeek.length);
        if (restSuggestion.suggest) insightsList.push(restSuggestion.reason);
        setRestDaySuggested(restSuggestion.suggest);

        setInsights(insightsList);
      } else {
        // No profile (or it could not be loaded): no verdicts about
        // being on track, and nothing stale from a previous load.
        setInsights([]);
        setRestDaySuggested(false);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  // On focus, not just mount: food and weight are logged on separate pages, and
  // coming back from one doesn't remount this tab.
  useFocusEffect(useCallback(() => { loadDashboard(); }, [loadDashboard]));

  // Today should always show the top of the page, not wherever you last
  // scrolled to. Two cases: switching back to this tab from elsewhere (a
  // focus event, not a press — isFocused() is still false while the event
  // fires, so this needs to be separate from the tabPress case below), and
  // re-tapping the tab while already on it (a press with no focus change,
  // which useFocusEffect never sees).
  const scrollRef = useRef<ScrollView>(null);
  useFocusEffect(
    useCallback(() => {
      scrollRef.current?.scrollTo({ y: 0, animated: false });
    }, []),
  );
  useEffect(() => {
    const unsubscribe = navigation.addListener('tabPress', () => {
      if (navigation.isFocused()) {
        scrollRef.current?.scrollTo({ y: 0, animated: true });
      }
    });
    return unsubscribe;
  }, [navigation]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    loadDashboard();
    refreshAvatar();
  }, [loadDashboard, refreshAvatar]);

  const handleGenerateWorkout = useCallback(async () => {
    // No profile yet: generation has nothing to build from, so the
    // button leads into setup instead of dead-ending on an alert.
    if (shouldShowSetupPrompt(profilePresence)) {
      finishSetup('today');
      return;
    }
    setGenerating(true);
    try {
      const session = await api.generateWorkout();
      if (session) {
        setWorkouts((prev) => [session, ...prev]);
        navigation.navigate('Train', { screen: 'WorkoutSession', params: { sessionId: session.sessionId } });
      } else {
        Alert.alert(
          'Finish setup first',
          'Your workout is built from your setup answers — finish setup and we’ll generate it.',
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Finish setup', onPress: () => finishSetup('today') },
          ],
        );
      }
    } catch {
      Alert.alert('Error', 'Could not generate workout. Please try again.');
    } finally {
      setGenerating(false);
    }
  }, [navigation, profilePresence, finishSetup]);

  // Any session dated today — completed or not — counts as "assigned".
  // Generating is only ever offered when today has no session at all; once
  // one exists (from either tab, or from a previous generate), the hero
  // just reflects it instead of risking a duplicate for the same date.
  const todayWorkout = workouts.find((w) => w.date === toDateString());
  const needsSetup = shouldShowSetupPrompt(profilePresence);
  const caloriesLeft = targets ? Math.max(0, Math.round(targets.calories - todayEaten.calories)) : null;
  const caloriePercent = targets && targets.calories > 0 ? Math.min(todayEaten.calories / targets.calories, 1) : 0;
  const proteinPercent = targets && targets.protein > 0 ? Math.min(todayEaten.protein / targets.protein, 1) : 0;
  const stepsPercent = Math.min(todaySteps / 10000, 1);

  const sortedWeights = [...weights].sort((a, b) => a.date.localeCompare(b.date));
  const latestWeight = sortedWeights.length > 0 ? sortedWeights[sortedWeights.length - 1].weightLbs : null;
  const rawRate = weeklyRate(sortedWeights);
  const recentRate = rawRate !== null ? roundTo(rawRate, 1) : null;
  const totalChange = sortedWeights.length >= 2 ? sortedWeights[sortedWeights.length - 1].weightLbs - sortedWeights[0].weightLbs : 0;
  const sinceDate = sortedWeights.length >= 2
    ? new Date(sortedWeights[0].date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : null;

  const completedExercises = todayWorkout ? todayWorkout.exercises.filter((e) => e.sets.every((s) => s.completed)).length : 0;
  const totalExercises = todayWorkout?.exercises.length ?? 0;
  // A workout already under way today is always "active" regardless of the
  // rest-day suggestion — that signal is about *tomorrow's* planning, not
  // about overriding a session you're already in.
  const heroMood = todayWorkout || !restDaySuggested ? 'active' : 'rest';
  const heroWidth = Dimensions.get('window').width - 32;

  if (loading) {
    return (
      <View style={[styles.centered, { backgroundColor: colors.canvas }]}>
        <ActivityIndicator size="large" color={colors.signal} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
    <ScrollView
      ref={scrollRef}
      style={{ flex: 1, backgroundColor: colors.canvas }}
      // +72 over the plain bottom inset — clears the floating CoachBubble
      // (48px tall, floating 16px above the tab bar) so the last card never
      // rests underneath it.
      contentContainerStyle={{ paddingBottom: 32 + 80 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.signal} />}
    >
      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top + 16 }]}>
        <View>
          <SectionLabel colors={colors}>
            {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
          </SectionLabel>
          <Text style={{ fontFamily: Fonts.serif, fontSize: 30, lineHeight: 34, color: colors.ink, marginTop: 8 }}>
            Good {getGreeting().toLowerCase()},{'\n'}{user?.name?.split(' ')[0] || 'there'}
          </Text>
        </View>
        <TouchableOpacity
          onPress={() => navigation.getParent()?.navigate('Profile')}
          style={{ marginTop: 4 }}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Profile and settings"
        >
          <Avatar colors={colors} size={60} borderWidth={1.5} />
          {/* Gear badge — the avatar alone read as a static initials chip,
              not a settings entry point. This makes "there's more here,
              tap me" explicit instead of relying on the user discovering it. */}
          <View style={[styles.avatarBadge, { backgroundColor: colors.signal, borderColor: colors.canvas }]}>
            <Settings size={11} color={colors.signalForeground} strokeWidth={2.4} />
          </View>
        </TouchableOpacity>
      </View>

      {/* Skipped setup: the way back in, on Today until a profile exists. */}
      {needsSetup && (
        <FinishSetupPrompt source="today" style={{ marginHorizontal: 16, marginTop: 20 }} />
      )}

      {/* Hero: workout resume / start */}
      <View style={[styles.heroCard, { backgroundColor: colors.surface }]}>
        <View style={[styles.heroImage, { backgroundColor: colors.surfaceInset }]}>
          <HeroVisual colors={colors} mood={heroMood} width={heroWidth} height={172} />
          <View style={[styles.heroImageWash, { backgroundColor: colors.canvas, opacity: 0.55 }]} />
          <View style={{ position: 'absolute', left: 20, bottom: 16 }}>
            <View style={[styles.pill, { backgroundColor: 'rgba(201,232,74,0.16)' }]}>
              <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.progress }} />
              <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 9.5, letterSpacing: 1, color: colors.progress, textTransform: 'uppercase' }}>
                {todayWorkout ? (todayWorkout.completed ? 'Completed' : 'In progress') : 'Today'}
              </Text>
            </View>
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 25, letterSpacing: -0.4, color: colors.ink, marginTop: 10 }}>
              {generating ? 'Building plan…' : todayWorkout ? todayWorkout.name : 'Ready to train'}
            </Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 13, color: colors.mutedForeground, marginTop: 4 }}>
              {todayWorkout
                ? todayWorkout.splitDay === 'cardio'
                  // Cardio swapped for off-plan exercise (a swim instead of
                  // a run) is done — say so, rather than "0 exercises".
                  ? (() => {
                      try {
                        const log = todayWorkout.cardioLog ? JSON.parse(todayWorkout.cardioLog) : null;
                        if (log?.type === 'swap' && log.note) return `Done — ${String(log.note).toLowerCase()}. That counts as today's cardio.`;
                      } catch { /* fall through */ }
                      return todayWorkout.duration ? `${todayWorkout.duration} min cardio` : 'Cardio';
                    })()
                  : `${totalExercises} exercises`
                : needsSetup
                  ? 'Your first week is built from your setup answers'
                  : 'Adapts to your history & goals'}
            </Text>
          </View>
        </View>
        <View style={{ padding: 20 }}>
          {todayWorkout && totalExercises > 0 && (
            <View style={styles.progressRow}>
              {Array.from({ length: totalExercises }).map((_, i) => (
                <View
                  key={i}
                  style={[styles.progressSeg, { backgroundColor: i < completedExercises ? colors.progress : colors.surfaceInset }]}
                />
              ))}
              <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11, color: colors.mutedForeground, marginLeft: 4 }}>
                {completedExercises}/{totalExercises}
              </Text>
            </View>
          )}
          <TouchableOpacity
            style={[styles.heroBtn, { backgroundColor: colors.signal }]}
            activeOpacity={0.85}
            disabled={generating}
            onPress={() => {
              if (todayWorkout) {
                navigation.navigate('Train', { screen: 'WorkoutSession', params: { sessionId: todayWorkout.sessionId } });
              } else {
                handleGenerateWorkout();
              }
            }}
          >
            {generating ? <ActivityIndicator color={colors.signalForeground} /> : (
              <>
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 15.5, color: colors.signalForeground }}>
                  {todayWorkout
                    ? (todayWorkout.completed ? "View today's workout" : 'Pick up where you left off')
                    : needsSetup
                      ? 'Finish setup to get your plan'
                      : 'Generate today’s workout'}
                </Text>
                <ArrowRight size={18} color={colors.signalForeground} strokeWidth={2.5} />
              </>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {/* Today's targets — or, with no profile yet, just what was logged.
          No 0/0 rings and no invented targets (audit finding #1). */}
      <View style={styles.sectionHeaderRow}>
        <SectionLabel colors={colors}>{targets ? "Today's targets" : 'Today so far'}</SectionLabel>
        <TouchableOpacity onPress={() => navigation.navigate('Food')}>
          <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11.5, color: colors.signal }}>Log food</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.ringRow}>
        {targets && caloriesLeft !== null ? (
          <>
            <RingStat colors={colors} percent={caloriePercent} color={colors.progress} value={String(caloriesLeft)} label="kcal left" />
            <RingStat
              colors={colors} percent={proteinPercent} color={colors.progress}
              value={`${Math.round(todayEaten.protein)}`} suffix={`/${Math.round(targets.protein)}`} label="protein"
            />
          </>
        ) : (
          <>
            <RingStat colors={colors} percent={0} color={colors.progress} value={String(Math.round(todayEaten.calories))} label="kcal logged" />
            <RingStat colors={colors} percent={0} color={colors.progress} value={`${Math.round(todayEaten.protein)}g`} label="protein logged" />
          </>
        )}
        <RingStat colors={colors} percent={stepsPercent} color={colors.info} value={formatSteps(todaySteps)} label="steps" />
      </View>

      {/* Deficit preview; the full version with ranges and per-day detail is on
          Progress, next to the weight trend it should explain. Needs a
          profile (resting burn), so it waits for setup instead of showing
          a second, CTA-less "complete your profile" card. */}
      {deficitData.profile && (
        <TouchableOpacity
          style={{ marginHorizontal: 16, marginTop: 24 }}
          activeOpacity={0.8}
          onPress={() => navigation.navigate('Progress', { screen: 'ProgressOverview', params: { tab: 'body' } })}
        >
          <CalorieDeficitCard compact colors={colors} {...deficitData} />
        </TouchableOpacity>
      )}

      {/* Progress preview — Progress is a tab now, so this card is a shortcut
          into it rather than the only way in, but it stays: user testing
          showed the full Progress tab still gets missed on first open, and a
          live weight trend right on Today gives people a reason to go find
          the tab in the first place. */}
      <TouchableOpacity
        style={[styles.trendCard, { backgroundColor: colors.surface }]}
        activeOpacity={0.8}
        onPress={() => navigation.navigate('Progress')}
      >
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <TrendingUp size={12} color={colors.progress} strokeWidth={2.5} />
            <SectionLabel colors={colors}>Progress</SectionLabel>
          </View>
          <ChevronRight size={16} color={colors.mutedForeground} />
        </View>

        {sortedWeights.length >= 2 && latestWeight !== null ? (
          <>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginTop: 10 }}>
              <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 28, letterSpacing: -0.5, color: colors.ink }}>{latestWeight}</Text>
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 12, color: colors.mutedForeground, marginLeft: 7 }}>lb</Text>
              </View>
              {recentRate !== null && (
                <View style={[styles.trendBadge, { backgroundColor: recentRate <= 0 ? 'rgba(201,232,74,0.14)' : 'rgba(245,145,72,0.14)' }]}>
                  <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12, color: recentRate <= 0 ? colors.progress : colors.signal }}>
                    {recentRate === 0 ? 'Recent: steady' : `Recent: ${recentRate > 0 ? '+' : ''}${recentRate.toFixed(1)} lb/wk`}
                  </Text>
                </View>
              )}
            </View>
            <View style={{ marginTop: 10 }}>
              <Sparkline values={sortedWeights.map((w) => w.weightLbs)} width={296} height={64} color={colors.progress} dotColor={colors.faint} />
            </View>
            {sinceDate && (
              <Text style={{ fontFamily: Fonts.sans, fontSize: 11.5, color: colors.mutedForeground, marginTop: 6 }}>
                {Math.abs(totalChange).toFixed(1)} lb {totalChange <= 0 ? 'down' : 'up'} since {sinceDate}
              </Text>
            )}
          </>
        ) : (
          <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, color: colors.mutedForeground, marginTop: 8, lineHeight: 18 }}>
            Log a weigh-in to start your trend — or tap in for strength and habit stats.
          </Text>
        )}
      </TouchableOpacity>

      {/* Coach entry card — with no Coach tab (five-slot bar, Log FAB
          centered), this card plus the orange Ask Coach pill carry coach
          discoverability from Today: real insight text plus a clear
          "ask anything" affordance. */}
      <TouchableOpacity
        style={[styles.coachCard, { backgroundColor: colors.surface }]}
        activeOpacity={0.8}
        onPress={() => {
          // Before setup there is no plan to be "on track" with; the card
          // leads into setup instead of claiming otherwise.
          if (needsSetup) { finishSetup('today'); return; }
          track('coach_entry_tapped', { source: 'today_card' });
          navigation.getParent()?.navigate('Coach');
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View style={[styles.coachIcon, { backgroundColor: colors.signal }]}>
              <Sparkles size={12} color={colors.signalForeground} strokeWidth={2.5} />
            </View>
            <SectionLabel colors={colors}>One thing tonight</SectionLabel>
          </View>
          <ChevronRight size={16} color={colors.mutedForeground} />
        </View>
        <Text style={{ fontFamily: Fonts.serif, fontSize: 19, lineHeight: 26, color: colors.ink }}>
          {insights[0] ?? (needsSetup
            ? 'Finish setup and I’ll build your targets and first week.'
            : targets
              ? 'You’re on track — keep the streak going!'
              : 'Log a meal or a workout and I’ll start spotting patterns.')}
        </Text>
        {insights[1] && (
          <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18, color: colors.mutedStrong, marginTop: 10 }}>
            {insights[1]}
          </Text>
        )}
        <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11.5, color: colors.signal, marginTop: 12 }}>
          {needsSetup ? 'Finish setup →' : 'Ask your coach anything →'}
        </Text>
      </TouchableOpacity>
    </ScrollView>
    <CoachBubble colors={colors} onPress={() => { track('coach_entry_tapped', { source: 'bubble' }); navigation.getParent()?.navigate('Coach'); }} />
    </View>
  );
}

function formatSteps(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function RingStat({ colors, percent, color, value, suffix, label }: {
  colors: any; percent: number; color: string; value: string; suffix?: string; label: string;
}) {
  return (
    <View style={[styles.ringStat, { backgroundColor: colors.surface }]}>
      <Ring percent={percent} trackColor={colors.trackMuted} fillColor={color} />
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 17, letterSpacing: -0.3, color: colors.ink, marginTop: 10 }}>
        {value}{suffix ? <Text style={{ color: colors.mutedForeground }}>{suffix}</Text> : null}
      </Text>
      <Text style={{ fontFamily: Fonts.sans, fontSize: 10.5, color: colors.mutedForeground, marginTop: 1 }}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', paddingTop: 60, paddingHorizontal: 20 },
  avatarBadge: {
    position: 'absolute', bottom: -2, right: -2, width: 22, height: 22, borderRadius: 11,
    borderWidth: 2, alignItems: 'center', justifyContent: 'center',
  },
  heroCard: { marginHorizontal: 16, marginTop: 24, borderRadius: 20, overflow: 'hidden' },
  heroImage: { height: 172, position: 'relative', justifyContent: 'flex-end' },
  heroImageWash: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 99, alignSelf: 'flex-start' },
  progressRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 16 },
  progressSeg: { flex: 1, height: 4, borderRadius: 2 },
  heroBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderRadius: 14, paddingVertical: 16 },
  sectionHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, marginTop: 30, marginBottom: 14 },
  ringRow: { flexDirection: 'row', gap: 10, marginHorizontal: 16 },
  ringStat: { flex: 1, borderRadius: 16, paddingVertical: 16, alignItems: 'center' },
  trendCard: { marginHorizontal: 16, marginTop: 24, borderRadius: 18, padding: 18 },
  trendBadge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 99 },
  coachCard: { marginHorizontal: 16, marginTop: 20, borderRadius: 18, padding: 20 },
  coachIcon: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
});
