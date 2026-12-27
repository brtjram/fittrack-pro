import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, TextInput, ScrollView, TouchableOpacity, Alert, Linking, ActivityIndicator, Platform, StyleSheet, Switch } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Pencil, User, Target, Dumbbell, Ruler, Heart, Bell, Flame, Download,
  ExternalLink, LogOut, ChevronLeft, Sparkles, Bot, ChartColumn, MessageSquare, Vibrate, Trash2,
} from 'lucide-react-native';
import Constants from 'expo-constants';
import { useTheme } from '../theme/useTheme';
import { useAuth } from '../hooks/useAuth';
import { useAvatar } from '../hooks/useAvatar';
import { Fonts } from '../theme/fonts';
import { Avatar } from '../components/Avatar';
import { SectionLabel, ListGroup, ListRow } from '../components/ui';
import * as api from '../services/api';
import { useFinishSetup } from '../hooks/useFinishSetup';
import { analyticsHeaders, isAnalyticsOptedOut, setAnalyticsOptedOut, track } from '../services/analytics';
import { isShakeFeedbackEnabled, setShakeFeedbackEnabled } from '../services/feedback';
import { getHealthKitStatus } from '../services/healthkit';
import { calculateMacroTargets } from '@fittrack/core/src/algorithms/macro-calculator';
import { applyAdaptiveAdjustment, calculateAdaptiveAdjustment, plannedPace } from '@fittrack/core';
import { resolveCurrentWeight, roundTo, shouldShowSetupPrompt, toDateString, weeklyRate } from '@fittrack/core';
import type { ProfilePresence, UserProfile, WeightEntry } from '@fittrack/core';
import type { TransformationChallenge } from '../services/api';

const SPLIT_LABEL: Record<string, string> = {
  ppl: 'PPL · 6 days', upper_lower: 'Upper/Lower · 4 days', full_body: 'Full body · 3 days', bro_split: 'Bro split · 5 days',
};
// Phrased as goals, not as what's happening — the weigh-in trend may be going
// the other way, and is shown separately.
const GOAL_LABEL: Record<string, string> = {
  fat_loss: 'Lose fat', muscle_gain: 'Build muscle', recomp: 'Recomp', maintain: 'Maintain', ai_coach: 'Coached plan', challenge: '12-week challenge',
};

// "Coached plan" on its own doesn't tell the user what they're actually
// working toward — ai_coach mode doesn't store a fat_loss/muscle_gain goal,
// it derives targets dynamically, so read the real direction off the
// current-vs-target weight instead of showing the mode name as the goal.
function goalLabel(profile: UserProfile, currentWeightLbs: number): string {
  if (profile.goal !== 'ai_coach') return GOAL_LABEL[profile.goal] ?? 'On a plan';
  if (profile.targetWeightLbs < currentWeightLbs) return GOAL_LABEL.fat_loss;
  if (profile.targetWeightLbs > currentWeightLbs) return GOAL_LABEL.muscle_gain;
  return GOAL_LABEL.maintain;
}

function trendLabel(rate: number | null): string {
  if (rate === null) return 'Recent trend: needs weigh-ins at least a week apart';
  const rounded = roundTo(rate, 1);
  if (rounded === 0) return 'Recent trend: steady';
  return `Recent trend: ${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} lb/week`;
}

export function SettingsScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { user, logout } = useAuth();
  const { refresh: refreshAvatar } = useAvatar();
  const finishSetup = useFinishSetup();
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<UserProfile | undefined>();
  const [profilePresence, setProfilePresence] = useState<ProfilePresence>('unknown');
  const [weights, setWeights] = useState<WeightEntry[]>([]);
  const [healthStatus, setHealthStatus] = useState<{ enabled: boolean; lastSync: string | null }>({ enabled: false, lastSync: null });
  const [challenge, setChallenge] = useState<TransformationChallenge | null>(null);
  const [applying, setApplying] = useState(false);
  const [shareUsage, setShareUsage] = useState<boolean | null>(null); // null: loading
  const [shakeFeedback, setShakeFeedback] = useState<boolean | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    try {
      // Settled independently — HealthKit throwing when it's unavailable
      // (every simulator, or a device that hasn't granted access) shouldn't
      // blank out profile/challenge data that loaded just fine.
      const [p, weights, hk, ch] = await Promise.allSettled([
        api.getUserProfileState(),
        api.getWeightEntries(30),
        getHealthKitStatus(),
        api.getTransformationChallenge(),
      ]);
      if (p.status === 'fulfilled') {
        setProfile(p.value.profile);
        setProfilePresence(p.value.presence);
      }
      if (hk.status === 'fulfilled') setHealthStatus({ enabled: hk.value.enabled, lastSync: hk.value.lastSync });
      if (ch.status === 'fulfilled') setChallenge(ch.value);
      if (weights.status === 'fulfilled') setWeights(weights.value);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { isAnalyticsOptedOut().then((optedOut) => setShareUsage(!optedOut)); }, []);
  useEffect(() => { isShakeFeedbackEnabled().then(setShakeFeedback); }, []);
  useEffect(() => {
    const unsub = navigation.addListener('focus', () => { load(); refreshAvatar(); });
    return unsub;
  }, [navigation, load, refreshAvatar]);

  const needsSetup = shouldShowSetupPrompt(profilePresence);
  // The finish-setup row below is a prompt like the Today/Food cards;
  // count it once per mount (focus reloads re-set the same presence).
  const setupShown = React.useRef(false);
  useEffect(() => {
    if (!needsSetup || setupShown.current) return;
    setupShown.current = true;
    track('setup_prompt_shown', { source: 'settings' });
  }, [needsSetup]);

  // Recomputed from fresh data so a stale screen or second tap can't apply a
  // change twice or overwrite a plan that was edited elsewhere.
  const applySuggestion = async (shownCalories: number) => {
    setApplying(true);
    try {
      const [p, w] = await Promise.all([api.getUserProfile(), api.getWeightEntries(30)]);
      if (!p) throw new Error('Could not load your profile. Please try again.');
      const today = toDateString();
      const fresh = calculateAdaptiveAdjustment(p, w, today);
      if (!fresh.shouldAdjust || fresh.newCalories !== shownCalories) {
        setProfile(p);
        setWeights(w);
        Alert.alert('Nothing was changed', 'This suggestion is out of date. Check the updated plan card.');
        return;
      }
      const updated = { ...p, nutritionTargetOverride: applyAdaptiveAdjustment(p, fresh, today) };
      await api.saveExistingProfile(p, updated);
      track('adaptive_plan_applied');
      setProfile(updated);
      setWeights(w);
    } catch (err) {
      Alert.alert('Could not apply', err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setApplying(false);
    }
  };

  const toggleShareUsage = async (share: boolean) => {
    setShareUsage(share);
    try {
      await setAnalyticsOptedOut(!share);
    } catch {
      setShareUsage(!(await isAnalyticsOptedOut()));
      Alert.alert('Could not save this setting', share
        ? 'Usage analytics are still off. Please try again.'
        : 'Usage analytics are off for now, but may turn back on when the app restarts. Please try again.');
    }
  };

  // Account deletion is irreversible and removes everything server-side, so
  // it takes typing DELETE plus a final confirmation. On success, signing
  // out locally drops the token/user and returns to the login screen.
  const handleDeleteAccount = () => {
    Alert.alert(
      'Delete your account?',
      'This permanently deletes your account and all your data — profile, workouts, food logs, weigh-ins, photos and coach history. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete forever',
          style: 'destructive',
          onPress: async () => {
            setDeleting(true);
            try {
              await api.deleteAccount(await analyticsHeaders());
              await logout();
            } catch (err) {
              setDeleting(false);
              Alert.alert(
                'Could not delete your account',
                err instanceof Error ? err.message : 'Please try again.',
              );
            }
          },
        },
      ],
    );
  };

  const handleLogout = () => {
    Alert.alert('Sign Out', 'Are you sure you want to sign out?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign Out', style: 'destructive', onPress: logout },
    ]);
  };

  if (loading) {
    return (
      <View style={[styles.centered, { backgroundColor: colors.canvas }]}>
        <ActivityIndicator size="large" color={colors.signal} />
      </View>
    );
  }

  // The weigh-in log (fed by both HealthKit syncs and manual weigh-ins) is
  // always fresher than the profile's one-time onboarding value — see
  // resolveCurrentWeight. Falls back to the profile only if nothing's ever
  // been logged.
  const currentWeight = profile ? resolveCurrentWeight(weights, profile.currentWeightLbs) : null;
  const macros = profile ? calculateMacroTargets(profile) : null;
  const pace = profile ? plannedPace(profile) : null;
  const suggestion = profile ? calculateAdaptiveAdjustment(profile, weights, toDateString()) : null;
  const planSentence = profile
    ? `Goal: ${goalLabel(profile, currentWeight ?? profile.currentWeightLbs).toLowerCase()}${pace !== null ? ` at a planned ${pace} lb a week` : ''}, ${SPLIT_LABEL[profile.preferredSplit]?.toLowerCase() ?? ''}.`
    : needsSetup
      ? 'Finish setup to get your targets and first week.'
      : 'Your plan will appear here once your profile loads.';

  const lastSyncFormatted = healthStatus.lastSync
    ? new Date(healthStatus.lastSync).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : null;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.canvas }} contentContainerStyle={{ paddingBottom: 40 }}>
      {/* Back — Profile is a pushed page now, not a modal sheet, so this
          reads as ordinary back navigation rather than "dismiss". */}
      <View style={{ paddingTop: insets.top + 12, paddingHorizontal: 16 }}>
        <TouchableOpacity onPress={() => navigation.getParent()?.goBack()} style={[styles.editBtn, { backgroundColor: colors.surface }]}>
          <ChevronLeft size={19} color={colors.ink} />
        </TouchableOpacity>
      </View>

      {/* Header */}
      <View style={[styles.header, { paddingTop: 4 }]}>
        <TouchableOpacity
          onPress={() => navigation.navigate('EditProfile')}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Change profile photo"
        >
          <Avatar colors={colors} size={56} />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={{ fontFamily: Fonts.serif, fontSize: 24, color: colors.ink }}>{user?.name || 'Athlete'}</Text>
          <Text style={{ fontFamily: Fonts.sans, fontSize: 11.5, color: colors.mutedForeground, marginTop: 4 }}>{user?.email}</Text>
        </View>
        <TouchableOpacity onPress={() => navigation.navigate('EditProfile')} style={[styles.editBtn, { backgroundColor: colors.surface }]}>
          <Pencil size={15} color={colors.mutedStrong} />
        </TouchableOpacity>
      </View>

      {/* Skipped setup: the way back in, in Settings as well as Today. */}
      {needsSetup && (
        <ListGroup colors={colors} style={{ marginHorizontal: 16, marginTop: 24 }}>
          <ListRow
            colors={colors}
            icon={<Sparkles size={17} color={colors.signal} />}
            title="Finish setup"
            subtitle="Set your targets and first week"
            isLast
            onPress={() => finishSetup('settings')}
          />
        </ListGroup>
      )}

      {/* Plan summary */}
      <View style={[styles.planCard, { backgroundColor: colors.surface }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
          <SectionLabel colors={colors}>Your plan right now</SectionLabel>
          {!needsSetup && (
            <TouchableOpacity onPress={() => navigation.navigate('GoalPace')}>
              <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11, color: colors.signal }}>Change</Text>
            </TouchableOpacity>
          )}
        </View>
        <Text style={{ fontFamily: Fonts.serif, fontSize: 18, lineHeight: 25, color: colors.ink }}>{planSentence}</Text>
        {profile && (
          <Text style={{ fontFamily: Fonts.sans, fontSize: 12, color: colors.mutedForeground, marginTop: 6 }}>{trendLabel(weeklyRate(weights))}</Text>
        )}
        {macros && profile && (
          <View style={styles.pillRow}>
            <Pill colors={colors} label={`${Math.round(macros.calories)} kcal`} progress />
            <Pill colors={colors} label={`${Math.round(macros.protein)}g protein`} progress />
            <Pill colors={colors} label={`${currentWeight ?? profile.currentWeightLbs} → ${profile.targetWeightLbs} lb`} />
            <Pill colors={colors} label={profile.experienceLevel.charAt(0).toUpperCase() + profile.experienceLevel.slice(1)} />
          </View>
        )}
        {suggestion && suggestion.status !== 'not_applicable' && (
          <View style={[styles.suggestion, { borderTopColor: colors.hairline }]}>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18, color: colors.mutedStrong }}>{suggestion.reason}</Text>
            {suggestion.shouldAdjust && (
              <TouchableOpacity
                onPress={() => applySuggestion(suggestion.newCalories)}
                disabled={applying}
                style={[styles.applyBtn, { backgroundColor: colors.progress, opacity: applying ? 0.6 : 1 }]}
              >
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13, color: colors.canvas }}>
                  {applying ? 'Applying…' : `Apply ${suggestion.newCalories} kcal`}
                </Text>
              </TouchableOpacity>
            )}
            {profile?.goal === 'ai_coach' && (
              <TouchableOpacity onPress={() => { track('coach_entry_tapped', { source: 'settings' }); navigation.getParent()?.navigate('Coach'); }}>
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 12, color: colors.signal }}>Open coach chat</Text>
              </TouchableOpacity>
            )}
          </View>
        )}
      </View>

      <View style={styles.sectionHeaderRow}><SectionLabel colors={colors}>Body & training</SectionLabel></View>
      <ListGroup colors={colors} style={styles.groupMargin}>
        <ListRow colors={colors} icon={<User size={17} color={colors.mutedStrong} />} title="Measurements"
          detail={profile ? `${profile.age} · ${profile.heightCm}cm · ${currentWeight ?? profile.currentWeightLbs} lb` : undefined}
          onPress={() => navigation.navigate('Measurements')} />
        <ListRow colors={colors} icon={<Target size={17} color={colors.mutedStrong} />} title="Goal & pace"
          detail={profile ? goalLabel(profile, currentWeight ?? profile.currentWeightLbs) : undefined}
          onPress={() => navigation.navigate('GoalPace')} />
        <ListRow colors={colors} icon={<Dumbbell size={17} color={colors.mutedStrong} />} title="Split & schedule"
          detail={profile ? SPLIT_LABEL[profile.preferredSplit] : undefined}
          onPress={() => navigation.navigate('SplitSchedule')} />
        <ListRow
          colors={colors}
          icon={<Sparkles size={17} color={profile?.goal === 'ai_coach' ? colors.progress : colors.mutedStrong} />}
          title="Coach mode"
          subtitle={profile?.goal === 'ai_coach' ? 'AI sets targets and training from your goal' : undefined}
          right={profile?.goal === 'ai_coach' ? <Pill colors={colors} label="AI coach" progress /> : undefined}
          onPress={() => navigation.navigate('CoachMode')}
        />
        <ListRow colors={colors} icon={<Ruler size={17} color={colors.mutedStrong} />} title="Units"
          detail={profile ? `${profile.weightUnit ?? 'lb'} · ${profile.heightUnit ?? 'cm'}` : undefined} isLast
          onPress={() => navigation.navigate('Units')} />
      </ListGroup>

      <View style={styles.sectionHeaderRow}><SectionLabel colors={colors}>Data & reminders</SectionLabel></View>
      <ListGroup colors={colors} style={styles.groupMargin}>
        <ListRow
          colors={colors}
          icon={<Heart size={17} color={colors.danger2} />}
          title={Platform.OS === 'ios' ? 'Apple Health' : 'Health Connect'}
          subtitle={Platform.OS !== 'ios'
            ? 'Coming soon on Android'
            : healthStatus.enabled ? `Synced ${lastSyncFormatted ?? 'recently'}` : 'Not connected'}
          right={healthStatus.enabled ? <View style={[styles.statusDot, { backgroundColor: colors.progress }]} /> : undefined}
          onPress={() => navigation.navigate('AppleHealth')}
        />
        <ListRow colors={colors} icon={<Bell size={17} color={colors.mutedStrong} />} title="Reminders" subtitle="Workout, meal & weigh-in nudges"
          onPress={() => navigation.navigate('NotificationSettings')} />
        <ListRow
          colors={colors} icon={<Flame size={17} color={colors.signal} />} title="12-week challenge"
          subtitle={challenge?.isActive ? `Week ${challenge.currentWeek}` : 'Not started'}
          onPress={() => navigation.navigate('TransformationChallenge')}
        />
        <ListRow colors={colors} icon={<Bot size={17} color={colors.mutedStrong} />} title="AI access" subtitle="Let your AI assistant read your data"
          onPress={() => navigation.navigate('AIAccess')} />
        <ListRow colors={colors} icon={<Download size={17} color={colors.mutedStrong} />} title="Export my data"
          onPress={() => navigation.navigate('ExportData')} />
        <ListRow colors={colors} icon={<ChartColumn size={17} color={colors.mutedStrong} />} title="Share usage analytics" chevron={false} isLast
          subtitle="Shows us which features get used. Your health data, weight, food details, messages, name and email are never sent."
          right={(
            <Switch
              value={shareUsage ?? false}
              onValueChange={toggleShareUsage}
              disabled={shareUsage === null}
              accessibilityLabel="Share usage analytics"
              trackColor={{ false: colors.surfaceInset, true: 'rgba(201,232,74,0.4)' }}
              thumbColor={shareUsage ? colors.progress : colors.mutedForeground}
            />
          )} />
      </ListGroup>

      <View style={styles.sectionHeaderRow}><SectionLabel colors={colors}>About</SectionLabel></View>
      <ListGroup colors={colors} style={styles.groupMargin}>
        <ListRow colors={colors} icon={<MessageSquare size={17} color={colors.signal} />} title="Send feedback"
          subtitle="Bug, idea, or anything confusing"
          onPress={() => navigation.getParent()?.navigate('Feedback', { source: 'profile', originScreen: 'ProfileMain' })} />
        <ListRow colors={colors} icon={<Vibrate size={17} color={colors.mutedStrong} />} title="Shake to send feedback" chevron={false}
          subtitle="Shake the phone anywhere except workouts and logging"
          right={(
            <Switch
              value={shakeFeedback ?? true}
              onValueChange={(v) => { setShakeFeedback(v); void setShakeFeedbackEnabled(v); }}
              disabled={shakeFeedback === null}
              accessibilityLabel="Shake to send feedback"
              trackColor={{ false: colors.surfaceInset, true: 'rgba(201,232,74,0.4)' }}
              thumbColor={shakeFeedback ? colors.progress : colors.mutedForeground}
            />
          )} />
        <ListRow colors={colors} title="Privacy policy" chevron={false}
          right={<ExternalLink size={15} color={colors.mutedStrong} />}
          onPress={() => Linking.openURL('https://myfittrack.pro/privacy')} />
        <ListRow colors={colors} title="Terms of service" chevron={false}
          right={<ExternalLink size={15} color={colors.mutedStrong} />}
          onPress={() => Linking.openURL('https://myfittrack.pro/terms')} />
        <ListRow colors={colors} title="Contact support" chevron={false} isLast
          right={<ExternalLink size={15} color={colors.mutedStrong} />}
          onPress={() => Linking.openURL('mailto:support@fittrackpro.app')} />
      </ListGroup>

      <TouchableOpacity onPress={handleLogout} style={[styles.signOutBtn, { backgroundColor: colors.surface }]} activeOpacity={0.7}>
        <LogOut size={16} color={colors.danger} />
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13.5, color: colors.danger }}>Sign out</Text>
      </TouchableOpacity>

      {/* Delete account (App Store requirement): type-to-confirm, then a
          final irreversible-warning alert in handleDeleteAccount. */}
      <View style={[styles.deleteCard, { backgroundColor: colors.surface }]}>
        {!deleteOpen ? (
          <TouchableOpacity
            onPress={() => setDeleteOpen(true)}
            style={styles.deleteRow}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Delete account"
          >
            <Trash2 size={16} color={colors.danger} />
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13.5, color: colors.danger }}>Delete account</Text>
          </TouchableOpacity>
        ) : (
          <View style={{ padding: 16 }}>
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.danger }}>
              Delete your account forever?
            </Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18, color: colors.mutedForeground, marginTop: 6 }}>
              This permanently deletes your account and all your data — profile, workouts,
              food logs, weigh-ins, photos and coach history. It cannot be undone, and
              signing up again starts from scratch. Type DELETE to confirm.
            </Text>
            <TextInput
              style={[styles.deleteInput, { borderColor: colors.hairline, color: colors.ink, backgroundColor: colors.canvas }]}
              value={deleteConfirmText}
              onChangeText={setDeleteConfirmText}
              placeholder="Type DELETE"
              placeholderTextColor={colors.mutedForeground}
              autoCapitalize="characters"
              autoCorrect={false}
              accessibilityLabel="Type DELETE to confirm account deletion"
            />
            <TouchableOpacity
              onPress={handleDeleteAccount}
              disabled={deleteConfirmText.trim() !== 'DELETE' || deleting}
              style={[styles.deleteBtn, {
                backgroundColor: colors.danger,
                opacity: deleteConfirmText.trim() === 'DELETE' && !deleting ? 1 : 0.4,
              }]}
              accessibilityRole="button"
              accessibilityLabel="Permanently delete my account"
            >
              {deleting
                ? <ActivityIndicator size="small" color={colors.canvas} />
                : <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13.5, color: colors.canvas }}>Permanently delete my account</Text>}
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => { setDeleteOpen(false); setDeleteConfirmText(''); }}
              disabled={deleting}
              style={{ marginTop: 12, alignSelf: 'center' }}
            >
              <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 12.5, color: colors.mutedForeground }}>Cancel</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      <Text style={{ fontFamily: Fonts.sans, fontSize: 10.5, color: colors.mutedForeground, textAlign: 'center', marginTop: 18 }}>
        FitTrack Pro {Constants.expoConfig?.version ?? '1.0.0'} (build {Constants.expoConfig?.ios?.buildNumber ?? '1'})
      </Text>
    </ScrollView>
  );
}

function Pill({ colors, label, progress }: { colors: any; label: string; progress?: boolean }) {
  return (
    <View style={[styles.pill, { backgroundColor: progress ? 'rgba(201,232,74,0.13)' : colors.surfaceInset }]}>
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 11, color: progress ? colors.progress : colors.mutedStrong }}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingTop: 62, paddingHorizontal: 24 },
  editBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  planCard: { marginHorizontal: 16, marginTop: 24, borderRadius: 18, padding: 19 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 14 },
  pill: { paddingHorizontal: 11, paddingVertical: 6, borderRadius: 99 },
  suggestion: { borderTopWidth: 1, marginTop: 16, paddingTop: 14, gap: 12 },
  applyBtn: { alignItems: 'center', borderRadius: 12, paddingVertical: 12 },
  sectionHeaderRow: { paddingHorizontal: 24, marginTop: 26, marginBottom: 12 },
  groupMargin: { marginHorizontal: 16 },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  signOutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginHorizontal: 16, marginTop: 20, borderRadius: 14, paddingVertical: 15 },
  deleteCard: { marginHorizontal: 16, marginTop: 12, borderRadius: 14 },
  deleteRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 15 },
  deleteInput: { borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, marginTop: 14, fontFamily: Fonts.sansSemiBold, fontSize: 14, letterSpacing: 2 },
  deleteBtn: { alignItems: 'center', borderRadius: 12, paddingVertical: 13, marginTop: 12 },
});
