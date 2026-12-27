import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  ActivityIndicator, RefreshControl, Alert, StyleSheet,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { Dumbbell, Trash2, RotateCcw, CheckCircle, ChevronRight, Zap, Calendar, CalendarClock, Activity } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { SectionLabel, PillButton, SwipeToDelete, CoachBubble } from '../components/ui';
import { ReschedulePanel } from '../components/ReschedulePanel';
import * as api from '../services/api';
import { FinishSetupPrompt } from '../components/FinishSetupPrompt';
import { useFinishSetup } from '../hooks/useFinishSetup';
import { track } from '../services/analytics';
import {
  ACTIVITY_LABELS, creditActivities, shiftDate, summarizeWeek, trainingStreak, shouldShowSetupPrompt,
  type ActivityLog, type ProfilePresence, type WorkoutSession,
} from '@fittrack/core';

// Cardio sessions have no exercises; say what happened instead. A session
// swapped for off-plan exercise carries the swap in cardioLog (server-side).
function cardioMeta(session: WorkoutSession): string | null {
  if (session.splitDay !== 'cardio') return null;
  try {
    const log = session.cardioLog ? JSON.parse(session.cardioLog) : null;
    if (log?.type === 'swap' && log.note) return `Done — ${String(log.note).toLowerCase()}`;
  } catch { /* fall through to duration */ }
  return session.duration ? `${session.duration} min cardio` : 'Cardio';
}

function toDateString(d?: Date): string {
  const dt = d ?? new Date();
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function WorkoutsScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const finishSetup = useFinishSetup();
  const [workouts, setWorkouts] = useState<WorkoutSession[]>([]);
  const [profilePresence, setProfilePresence] = useState<ProfilePresence>('unknown');
  const [deletedWorkouts, setDeletedWorkouts] = useState<WorkoutSession[]>([]);
  const [showDeleted, setShowDeleted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generatingWeek, setGeneratingWeek] = useState(false);
  const [reschedulingId, setReschedulingId] = useState<string | null>(null);
  const [movingTo, setMovingTo] = useState<string | null>(null);
  // Exercise done outside the plan, logged by hand or synced from Apple Health.
  const [activities, setActivities] = useState<ActivityLog[]>([]);
  // Deletion is deferred: tapping "Delete" removes the card from view immediately
  // and shows it under "Deleted", but the actual server-side delete (which is
  // permanent — there's no server-side trash/soft-delete) only fires after this
  // grace period. Restoring within the window cancels the pending API call
  // entirely, so a same-second "oops" tap never touches the database.
  const DELETE_GRACE_MS = 8000;
  const pendingDeletes = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const loadWorkouts = useCallback(async () => {
    try {
      const today = toDateString();
      const [sessions, profileState, logs] = await Promise.all([
        api.getRecentWorkouts(20),
        api.getUserProfileState(),
        api.getActivityLogs(shiftDate(today, -27), today),
      ]);
      // A reload must not resurrect workouts still in their delete grace period.
      setWorkouts(sessions.filter((s) => !pendingDeletes.current.has(s.sessionId)));
      setProfilePresence(profileState.presence);
      setActivities(logs);

    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { loadWorkouts(); }, [loadWorkouts]);
  // Coming back from logging an activity (or a Health sync) should show it,
  // including a planned cardio session it swapped in for.
  useFocusEffect(useCallback(() => { loadWorkouts(); }, [loadWorkouts]));

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    loadWorkouts();
  }, [loadWorkouts]);

  const handleDelete = useCallback((sessionId: string) => {
    const workout = workouts.find((w) => w.sessionId === sessionId);
    if (!workout) return;

    Alert.alert('Delete Workout', `Delete "${workout.name}"?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete', style: 'destructive', onPress: () => {
          setWorkouts((prev) => prev.filter((w) => w.sessionId !== sessionId));
          setDeletedWorkouts((prev) => [...prev, workout]);

          // Don't call the (permanent, unrecoverable) delete API right away —
          // give the user a real window to hit "Restore" before it's gone for good.
          const timer = setTimeout(() => {
            pendingDeletes.current.delete(sessionId);
            api.deleteWorkout(sessionId).catch(() => {});
          }, DELETE_GRACE_MS);
          pendingDeletes.current.set(sessionId, timer);
        },
      },
    ]);
  }, [workouts]);

  // Generation builds from the setup answers; with no profile yet the
  // buttons lead into setup instead of dead-ending (audit finding #1).
  const promptFinishSetup = useCallback((what: string) => {
    Alert.alert(
      'Finish setup first',
      `${what} is built from your setup answers — finish setup and we’ll generate it.`,
      [
        { text: 'Not now', style: 'cancel' },
        { text: 'Finish setup', onPress: () => finishSetup('train') },
      ],
    );
  }, [finishSetup]);

  const handleGenerateWeek = useCallback(async () => {
    if (shouldShowSetupPrompt(profilePresence)) {
      finishSetup('train');
      return;
    }
    setGeneratingWeek(true);
    try {
      const sessions = await api.generateWeekWorkouts();
      if (sessions.length === 0) {
        promptFinishSetup('Your week');
        return;
      }
      setWorkouts((prev) => {
        const existingIds = new Set(prev.map((w) => w.sessionId));
        const newSessions = sessions.filter((s) => !existingIds.has(s.sessionId));
        return [...newSessions, ...prev].sort((a, b) => a.date.localeCompare(b.date));
      });
      Alert.alert('Week Planned!', `${sessions.length} workouts scheduled for this week.`);
    } catch {
      Alert.alert('Error', 'Could not plan the week. Please try again.');
    } finally {
      setGeneratingWeek(false);
    }
  }, [profilePresence, finishSetup, promptFinishSetup]);

  const handleGenerate = useCallback(async () => {
    if (shouldShowSetupPrompt(profilePresence)) {
      finishSetup('train');
      return;
    }
    setGenerating(true);
    try {
      const session = await api.generateWorkout();
      if (!session) {
        promptFinishSetup('Your workout');
        return;
      }
      setWorkouts((prev) => [session, ...prev]);
      navigation.navigate('WorkoutSession', { sessionId: session.sessionId });
    } catch {
      Alert.alert('Error', 'Could not generate workout. Please try again.');
    } finally {
      setGenerating(false);
    }
  }, [navigation, profilePresence, finishSetup, promptFinishSetup]);

  const handleReinstate = useCallback(async (sessionId: string) => {
    const workout = deletedWorkouts.find((w) => w.sessionId === sessionId);
    if (!workout) return;

    const timer = pendingDeletes.current.get(sessionId);
    if (timer) {
      // Still within the grace window — the API delete never fired, so there's
      // nothing to undo server-side, just cancel it.
      clearTimeout(timer);
      pendingDeletes.current.delete(sessionId);
    } else {
      // Grace period already elapsed and the row is actually gone server-side —
      // recreate it.
      await api.saveWorkout(workout);
    }
    setDeletedWorkouts((prev) => prev.filter((w) => w.sessionId !== sessionId));
    setWorkouts((prev) => [...prev, workout].sort((a, b) => b.date.localeCompare(a.date)));
  }, [deletedWorkouts]);

  const handleReschedule = useCallback(async (sessionId: string, date: string) => {
    setMovingTo(date);
    try {
      const { mode, moves } = await api.rescheduleWorkout(sessionId, date, toDateString());
      if (mode !== 'unchanged') track('workout_rescheduled', { kind: mode });
      const newDates = new Map(moves.map((m) => [m.sessionId, m.to]));
      // Applied here rather than reloading, which would bring back workouts
      // still in their delete grace period.
      const applyMoves = (list: WorkoutSession[]) => list.map((w) => ({ ...w, date: newDates.get(w.sessionId) ?? w.date }));
      setWorkouts((prev) => applyMoves(prev).sort((a, b) => b.date.localeCompare(a.date)));
      setDeletedWorkouts(applyMoves);
      setReschedulingId(null);
    } catch (e) {
      Alert.alert('Not Moved', e instanceof Error ? e.message : 'Could not move this workout. Please try again.');
    } finally {
      setMovingTo(null);
    }
  }, []);

  const handleDeleteActivity = useCallback((activity: ActivityLog) => {
    if (!activity.id) return;
    Alert.alert('Delete activity', `Delete this ${ACTIVITY_LABELS[activity.type].toLowerCase()}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete', style: 'destructive', onPress: async () => {
          setActivities((prev) => prev.filter((a) => a.id !== activity.id));
          try {
            await api.deleteActivityLog(activity.id!);
            // If it had swapped in for planned cardio, that session is
            // not-done again server-side; reload to show it.
            loadWorkouts();
          } catch {
            loadWorkouts();
          }
        },
      },
    ]);
  }, [loadWorkouts]);

  const today = toDateString();
  const todayWorkouts = workouts.filter((w) => w.date === today && !w.completed);
  // This week's credit, off-plan exercise included: a swim on a run day
  // counts as that day's cardio instead of leaving the run undone.
  const weekStart = shiftDate(today, -((new Date().getDay() + 6) % 7)); // Monday
  const week = summarizeWeek({
    activities, plannedSessions: workouts, weekStart, weekEnd: shiftDate(weekStart, 6),
  });
  const streak = trainingStreak(
    creditActivities({ activities, plannedSessions: workouts }).trainingDays, today,
  );
  const recentActivities = [...activities].reverse().slice(0, 5);
  // Completed or not, a session already dated today means there's nothing
  // left to generate — offering "Next workout" anyway just risks creating
  // a second session for the same date.
  const hasTodayWorkout = workouts.some((w) => w.date === today);
  const upcomingWorkouts = workouts.filter((w) => !w.completed && w.date > today);
  const inProgressWorkouts = workouts.filter((w) => !w.completed && w.date !== today && w.date <= today);
  const completedWorkouts = workouts.filter((w) => w.completed);

  if (loading) {
    return (
      <View style={[styles.centered, { backgroundColor: colors.canvas }]}>
        <ActivityIndicator size="large" color={colors.signal} />
      </View>
    );
  }

  // Swipe left to delete, rather than a permanent Trash2 button riding
  // alongside every card — matches the native iOS row-action pattern and
  // gives the card itself the full row width to breathe.
  const renderWorkoutCard = (session: WorkoutSession) => {
    const dateStr = new Date(session.date + 'T00:00:00').toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric',
    });
    const exerciseCount = session.exercises.length;
    const completedCount = session.exercises.filter((e) => e.sets.every((s) => s.completed)).length;
    const isToday = session.date === today;
    const rescheduling = reschedulingId === session.sessionId;

    return (
      <View key={session.sessionId} style={{ marginBottom: 12 }}>
        <SwipeToDelete colors={colors} onDelete={() => handleDelete(session.sessionId)}>
          <TouchableOpacity
            style={[
              styles.card,
              { backgroundColor: colors.surface, borderColor: isToday && !session.completed ? colors.signal : colors.hairline },
              isToday && !session.completed && { borderWidth: 1.5 },
            ]}
            onPress={() => navigation.navigate('WorkoutSession', { sessionId: session.sessionId })}
            activeOpacity={0.7}
          >
            <View style={styles.cardLeft}>
              <View style={[styles.cardIcon, { backgroundColor: session.completed ? 'rgba(201,232,74,0.14)' : 'rgba(245,145,72,0.14)' }]}>
                {session.completed
                  ? <CheckCircle size={20} color={colors.progress} />
                  : <Dumbbell size={20} color={colors.signal} />
                }
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.cardName, { color: colors.ink }]} numberOfLines={1}>{session.name}</Text>
                <Text style={[styles.cardMeta, { color: colors.mutedForeground }]}>
                  {dateStr} · {cardioMeta(session) ?? `${exerciseCount} exercises`}
                </Text>
              </View>
            </View>
            <View style={styles.cardRight}>
              {!session.completed && exerciseCount > 0 && (
                <Text style={[styles.cardProgress, { color: colors.signal }]}>
                  {completedCount}/{exerciseCount}
                </Text>
              )}
              <ChevronRight size={18} color={colors.mutedForeground} />
            </View>
          </TouchableOpacity>
        </SwipeToDelete>
        {!session.completed && (
          <TouchableOpacity
            onPress={() => setReschedulingId(rescheduling ? null : session.sessionId)}
            disabled={movingTo !== null}
            accessibilityRole="button"
            accessibilityLabel={rescheduling ? 'Cancel rescheduling' : `Reschedule ${session.name}`}
            accessibilityState={{ expanded: rescheduling }}
            style={styles.rescheduleBtn}
            activeOpacity={0.7}
          >
            <CalendarClock size={14} color={colors.mutedStrong} />
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.mutedStrong }}>{rescheduling ? 'Cancel' : 'Reschedule'}</Text>
          </TouchableOpacity>
        )}
        {rescheduling && !session.completed && (
          <ReschedulePanel
            session={session}
            workouts={workouts}
            colors={colors}
            movingTo={movingTo}
            onMove={(date) => handleReschedule(session.sessionId, date)}
          />
        )}
      </View>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      {/* Header */}
      <View style={[styles.header, { backgroundColor: colors.canvas, paddingTop: insets.top + 16 }]}>
        <Text style={{ fontFamily: Fonts.serif, fontSize: 30, color: colors.ink, marginBottom: 14 }}>Train</Text>
        <View style={styles.generateRow}>
          <PillButton
            colors={colors}
            style={{ flex: 1 }}
            onPress={hasTodayWorkout
              ? () => navigation.navigate('WorkoutSession', { sessionId: workouts.find((w) => w.date === today)!.sessionId })
              : handleGenerate}
            disabled={generating || generatingWeek}
            label={generating ? 'Generating…' : hasTodayWorkout ? "Today's workout" : 'Generate workout'}
            icon={generating
              ? <ActivityIndicator size="small" color={colors.signalForeground} />
              : hasTodayWorkout
                ? <Dumbbell size={15} color={colors.signalForeground} />
                : <Zap size={15} color={colors.signalForeground} />}
          />
          <PillButton
            colors={colors}
            tone="ghost"
            style={{ flex: 1 }}
            onPress={handleGenerateWeek}
            disabled={generating || generatingWeek}
            label={generatingWeek ? 'Planning…' : 'Plan week'}
            icon={generatingWeek ? <ActivityIndicator size="small" color={colors.ink} /> : <Calendar size={15} color={colors.ink} />}
          />
        </View>
        <PillButton
          colors={colors}
          tone="ghost"
          style={{ marginTop: 10 }}
          onPress={() => navigation.navigate('LogActivity')}
          label="Log activity — swim, run, hike…"
          icon={<Activity size={15} color={colors.ink} />}
        />
      </View>

      <ScrollView
        style={{ flex: 1 }}
        // +72 clears the floating CoachBubble (48px tall, floating 16px
        // above the tab bar) so a swiped-to-delete card at the bottom of
        // the list never rests underneath — and can't intercept a swipe
        // gesture that would otherwise start there.
        contentContainerStyle={{ padding: 16, paddingBottom: 16 + 80 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.signal} />}
      >
        {shouldShowSetupPrompt(profilePresence) && (
          <FinishSetupPrompt
            source="train"
            body="Your workouts are built from your setup answers — goal, days, equipment. Finish setup and we’ll generate your first week."
            style={{ marginBottom: 16 }}
          />
        )}
        {(week.trainingDays > 0 || week.plannedCardio > 0) && (
          <View style={[styles.weekCard, { backgroundColor: colors.surface, borderColor: colors.hairline }]}>
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>
              This week: {week.trainingDays} training {week.trainingDays === 1 ? 'day' : 'days'}
              {streak > 1 ? ` · ${streak}-day streak` : ''}
            </Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, color: colors.mutedForeground, marginTop: 3 }}>
              {week.plannedCardio > 0
                ? `Cardio ${week.doneCardio} of ${week.plannedCardio} done${week.swappedCardio > 0 ? ` (${week.swappedCardio} swapped for something else — that counts)` : ''}`
                : 'Off-plan exercise counts here too.'}
              {week.extraCardio > 0 ? ` · ${week.extraCardio} extra cardio` : ''}
            </Text>
          </View>
        )}

        {todayWorkouts.length > 0 && (
          <Section title="Today" colors={colors}>
            {todayWorkouts.map(renderWorkoutCard)}
          </Section>
        )}

        {upcomingWorkouts.length > 0 && (
          <Section title="Upcoming" colors={colors}>
            {upcomingWorkouts.map(renderWorkoutCard)}
          </Section>
        )}

        {inProgressWorkouts.length > 0 && (
          <Section title="In Progress" colors={colors}>
            {inProgressWorkouts.map(renderWorkoutCard)}
          </Section>
        )}

        {completedWorkouts.length > 0 && (
          <Section title="Recent" colors={colors}>
            {completedWorkouts.slice(0, 5).map(renderWorkoutCard)}
          </Section>
        )}

        {recentActivities.length > 0 && (
          <Section title="Logged activity" colors={colors}>
            {recentActivities.map((activity) => (
              <View key={activity.id ?? `${activity.date}-${activity.type}`} style={[styles.activityRow, { backgroundColor: colors.surface, borderColor: colors.hairline }]}>
                <View style={[styles.cardIcon, { backgroundColor: 'rgba(201,232,74,0.14)' }]}>
                  <Activity size={20} color={colors.progress} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.cardName, { color: colors.ink }]}>
                    {ACTIVITY_LABELS[activity.type]} · {activity.durationMin} min
                    {activity.intensity ? ` · ${activity.intensity}` : ''}
                  </Text>
                  <Text style={[styles.cardMeta, { color: colors.mutedForeground }]}>
                    {new Date(activity.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
                    {activity.source === 'healthkit' ? ' · from Apple Health' : ''}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => handleDeleteActivity(activity)}
                  accessibilityRole="button"
                  accessibilityLabel={`Delete ${ACTIVITY_LABELS[activity.type]} activity`}
                  style={{ padding: 8 }}
                >
                  <Trash2 size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>
            ))}
          </Section>
        )}

        {deletedWorkouts.length > 0 && (
          <View style={{ marginTop: 8 }}>
            <TouchableOpacity onPress={() => setShowDeleted(!showDeleted)} style={styles.deletedToggle}>
              <Trash2 size={13} color={colors.mutedForeground} />
              <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12, color: colors.mutedForeground }}>
                Deleted ({deletedWorkouts.length})  {showDeleted ? '↑' : '↓'}
              </Text>
            </TouchableOpacity>
            {showDeleted && deletedWorkouts.map((session) => (
              <View key={session.sessionId} style={[styles.deletedCard, { borderColor: colors.hairline }]}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.mutedForeground, textDecorationLine: 'line-through' }}>
                    {session.name}
                  </Text>
                  <Text style={{ fontFamily: Fonts.sans, fontSize: 11, color: colors.mutedForeground, marginTop: 2 }}>
                    {new Date(session.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
                  </Text>
                </View>
                <TouchableOpacity
                  style={[styles.reinstateBtn, { backgroundColor: 'rgba(245,145,72,0.14)' }]}
                  onPress={() => handleReinstate(session.sessionId)}
                  activeOpacity={0.7}
                >
                  <RotateCcw size={13} color={colors.signal} />
                  <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12, color: colors.signal, marginLeft: 4 }}>Restore</Text>
                </TouchableOpacity>
              </View>
            ))}
          </View>
        )}

        {workouts.length === 0 && deletedWorkouts.length === 0 && (
          <View style={styles.emptyState}>
            <View style={[styles.emptyIcon, { backgroundColor: colors.surface }]}>
              <Dumbbell size={32} color={colors.signal} />
            </View>
            <Text style={{ fontFamily: Fonts.serif, fontSize: 19, color: colors.ink, marginBottom: 8 }}>No workouts yet</Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 13, lineHeight: 19, textAlign: 'center', color: colors.mutedForeground }}>
              {shouldShowSetupPrompt(profilePresence)
                ? 'Finish setup above and your first week will be generated from your answers.'
                : 'Tap "Generate workout" to get a plan personalised to your goals and training history.'}
            </Text>
          </View>
        )}
      </ScrollView>
      {/* Two levels up: this screen sits inside TrainStack, inside the
          Progress-sibling MainTabs tab navigator, inside RootStack (where
          Coach now lives as a pushed screen). */}
      <CoachBubble colors={colors} onPress={() => { track('coach_entry_tapped', { source: 'bubble' }); navigation.getParent()?.getParent()?.navigate('Coach'); }} />
    </View>
  );
}

function Section({ title, colors, children }: { title: string; colors: any; children: React.ReactNode }) {
  return (
    <View style={{ marginBottom: 24 }}>
      <SectionLabel colors={colors} style={{ marginBottom: 10 }}>{title}</SectionLabel>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header: { paddingTop: 60, paddingHorizontal: 16, paddingBottom: 12 },
  generateRow: { flexDirection: 'row', gap: 10 },
  card: { borderWidth: 1, borderRadius: 18, padding: 18, flexDirection: 'row', alignItems: 'center' },
  weekCard: { borderWidth: 1, borderRadius: 18, padding: 16, marginBottom: 24 },
  activityRow: { borderWidth: 1, borderRadius: 18, padding: 14, flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 12 },
  cardLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14 },
  cardIcon: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  cardName: { fontFamily: Fonts.sansSemiBold, fontSize: 16, marginBottom: 3 },
  cardMeta: { fontFamily: Fonts.sans, fontSize: 12.5 },
  cardRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cardProgress: { fontFamily: Fonts.sansSemiBold, fontSize: 13 },
  rescheduleBtn: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-end', gap: 6, paddingHorizontal: 10, paddingVertical: 10 },
  deletedToggle: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 10 },
  deletedCard: {
    flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderStyle: 'dashed',
    borderRadius: 14, padding: 14, marginBottom: 8, opacity: 0.65,
  },
  reinstateBtn: { flexDirection: 'row', alignItems: 'center', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 },
  emptyState: { alignItems: 'center', paddingTop: 60, paddingHorizontal: 32 },
  emptyIcon: { width: 72, height: 72, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginBottom: 16 },
});
