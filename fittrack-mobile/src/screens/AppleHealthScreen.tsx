import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, ScrollView, TouchableOpacity, Switch, Alert, ActivityIndicator, Platform, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, Heart, RefreshCw, CircleCheckBig, Footprints, Flame, Activity, Scale, Utensils, Lock, TriangleAlert, Percent, Moon, History } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { SectionLabel, ListGroup, ListRow } from '../components/ui';
import { getHealthKitStatus, setHealthKitEnabled, requestHealthKitPermissions, syncHealthKitToServer, RESYNC_DAYS, type HealthKitStatus } from '../services/healthkit';
import { runManualSync, startHealthAutoSync, stopHealthAutoSync } from '../services/health-auto-sync';
import { importHealthKitActivities } from '../services/activity-sync';
import * as api from '../services/api';
import { track } from '../services/analytics';
import { backfillFoodToHealth, isFoodWriteEnabled, setFoodWriteEnabled } from '../services/food-log';
import { FOOD_BACKFILL_DAYS, resolveLatestBodyFat, shiftDate, toDateString } from '@fittrack/core';
import type { DailyActivity } from '@fittrack/core';

export function AppleHealthScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<HealthKitStatus>({ available: false, enabled: false, lastSync: null });
  // Days covered by the sync in progress; null when idle.
  const [syncingDays, setSyncingDays] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const syncing = syncingDays !== null;
  const resyncing = syncingDays === RESYNC_DAYS;
  const [loading, setLoading] = useState(true);
  const [latest, setLatest] = useState<{ steps: number | null; activeCalories: number | null; restingHeartRate: number | null; sleepHours: number | null; weight: number | null; bodyFatPercent: number | null }>({
    steps: null, activeCalories: null, restingHeartRate: null, sleepHours: null, weight: null, bodyFatPercent: null,
  });
  const [daysSynced, setDaysSynced] = useState(0);
  const [history, setHistory] = useState<DailyActivity[]>([]);
  // Range of the last sync if Health returned nothing for it.
  const [noDataDays, setNoDataDays] = useState<number | null>(null);
  const [foodWrite, setFoodWrite] = useState(false);
  const [backfilling, setBackfilling] = useState(false);

  const load = useCallback(async () => {
    try {
      // Settled independently — if the activities/weights fetch fails
      // transiently, that shouldn't blank out `status` back to its default
      // (available: false), which hides the enable toggle entirely.
      const [hk, activities, weights, food] = await Promise.allSettled([
        getHealthKitStatus(),
        api.getDailyActivities(7),
        // More than 1: body fat only rides along with a weigh-in on days a
        // smart scale actually measured it, so resolveLatestBodyFat below
        // needs enough history to find the last day that had one, not just
        // whatever the single most recent weight row happens to carry.
        api.getWeightEntries(30),
        isFoodWriteEnabled(),
      ]);
      setFoodWrite(food.status === 'fulfilled' && food.value);
      if (hk.status === 'fulfilled') setStatus(hk.value);
      const rawActivityList = activities.status === 'fulfilled' ? activities.value : [];
      const weightList = weights.status === 'fulfilled' ? weights.value : [];
      // A pre-fix HealthKit sync bug (see healthkit.ts) once wrote rows with
      // an unparseable date; those stale rows still exist server-side and
      // would otherwise render as "Invalid Date" here — same guard as
      // AnalyticsScreen's validActivities filter.
      const activityList = rawActivityList.filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a.date));
      const sorted = [...activityList].sort((a, b) => b.date.localeCompare(a.date));
      setLatest({
        steps: sorted[0]?.steps ?? null,
        activeCalories: sorted[0]?.activeCalories ?? null,
        restingHeartRate: sorted[0]?.restingHeartRate ?? null,
        sleepHours: sorted[0]?.sleepHours ?? null,
        weight: weightList[0]?.weightLbs ?? null,
        bodyFatPercent: resolveLatestBodyFat(weightList),
      });
      setHistory(sorted);
      setDaysSynced(activityList.filter((a) => a.source === 'healthkit').length);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleToggle = async (value: boolean) => {
    if (value) {
      if (Platform.OS !== 'ios') { Alert.alert('Not Available', 'HealthKit is only available on iOS devices.'); return; }
      const granted = await requestHealthKitPermissions();
      if (!granted) {
        Alert.alert('Permission Required', 'Enable Health access in Settings → Privacy & Security → Health → FitTrack Pro.');
        return;
      }
      await setHealthKitEnabled(true);
      setStatus((s) => ({ ...s, enabled: true }));
      handleSync();
      void startHealthAutoSync();
    } else {
      await setHealthKitEnabled(false);
      await stopHealthAutoSync();
      setStatus((s) => ({ ...s, enabled: false }));
    }
  };

  const runSync = async (days: number) => {
    setSyncingDays(days);
    let tracked = false;
    try {
      // Re-requesting is a no-op for types already granted and silent for
      // types already denied — but it's what actually surfaces the iOS
      // permission prompt for a *newly added* read type (e.g. Sleep) to
      // someone who enabled HealthKit before that type existed here.
      // Without this, initHealthKit was only ever called once at the
      // original toggle-on, so a new type would silently return empty
      // results forever instead of ever getting asked about.
      await requestHealthKitPermissions();
      const result = await runManualSync(() => syncHealthKitToServer(
        api.saveDailyActivity, api.addWeightEntry, days,
        days === RESYNC_DAYS ? (done, total) => setProgress({ done, total }) : undefined,
        { syncWorkouts: importHealthKitActivities },
      ));
      // The number of days saved, not anything read from Health.
      track('healthkit_sync', { result: result.errors > 0 ? 'failure' : 'success', sample_count: result.synced });
      tracked = true;
      setNoDataDays(result.hasData ? null : days);
      await load();
      if (days === RESYNC_DAYS && result.hasData) {
        if (result.errors > 0) {
          Alert.alert('Re-sync Incomplete', `${result.errors === 1 ? '1 day' : `${result.errors} days`} could not be fully saved. Check your connection and re-sync again.`);
        } else {
          Alert.alert('Re-sync Complete', `The last ${RESYNC_DAYS} days are up to date with Health.`);
        }
      }
    } catch {
      if (!tracked) track('healthkit_sync', { result: 'failure' });
      Alert.alert('Sync Failed', 'Could not sync HealthKit data. Please try again.');
    } finally {
      setSyncingDays(null);
      setProgress(null);
    }
  };

  const handleSync = () => runSync(7);

  const handleResync = async () => {
    setSyncingDays(RESYNC_DAYS); // Also blocks both buttons while checking.
    let manualDays: number;
    try {
      const today = toDateString();
      const saved = await api.getDailyActivitiesByDateRange(shiftDate(today, -RESYNC_DAYS), today);
      manualDays = saved.filter((a) => a.source !== 'healthkit').length;
    } catch {
      setSyncingDays(null);
      Alert.alert('Re-sync Failed', 'Could not check for manual entries, so nothing was changed. Please try again.');
      return;
    }
    if (manualDays === 0) {
      await runSync(RESYNC_DAYS);
      return;
    }
    setSyncingDays(null);
    Alert.alert(
      'Replace manual entries?',
      `${manualDays === 1 ? '1 day was' : `${manualDays} days were`} entered by hand in the last ${RESYNC_DAYS} days. Where Health has data for the same day, it replaces your steps, active calories, heart rate and sleep. This can't be undone.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Re-sync', style: 'destructive', onPress: () => { runSync(RESYNC_DAYS); } },
      ],
    );
  };

  const handleFoodWriteToggle = async (value: boolean) => {
    try {
      const on = await setFoodWriteEnabled(value);
      setFoodWrite(on);
      if (value && !on) {
        Alert.alert('Permission Required', 'To add your food to Health, turn on Dietary Energy, Protein, Carbohydrates and Total Fat in Settings → Privacy & Security → Health → FitTrack Pro.');
      }
    } catch {
      Alert.alert('Something Went Wrong', 'Could not change this setting. Please try again.');
    }
  };

  const handleFoodBackfill = async () => {
    setBackfilling(true);
    try {
      const count = await backfillFoodToHealth();
      track('healthkit_backfill', { result: 'success', entry_count: count });
      Alert.alert(
        count === 0 ? 'Nothing to Add' : 'Food Added',
        count === 0
          ? `You have no food logged in the last ${FOOD_BACKFILL_DAYS} days.`
          : `${count === 1 ? '1 food entry' : `${count} food entries`} from the last ${FOOD_BACKFILL_DAYS} days ${count === 1 ? 'is' : 'are'} in Health.`,
      );
    } catch {
      track('healthkit_backfill', { result: 'failure' });
      Alert.alert('Could Not Add Food', 'Some food may be missing from Health. It is safe to try again: nothing is added twice.');
    } finally {
      setBackfilling(false);
    }
  };

  if (loading) {
    return (
      <View style={[styles.centered, { backgroundColor: colors.canvas }]}>
        <ActivityIndicator size="large" color={colors.signal} />
      </View>
    );
  }

  const lastSyncFormatted = status.lastSync
    ? new Date(status.lastSync).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : 'Never';

  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={[styles.circleBtn, { backgroundColor: colors.surface }]}>
          <ChevronLeft size={19} color={colors.ink} />
        </TouchableOpacity>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink, flex: 1, marginLeft: 12 }}>{Platform.OS === 'ios' ? 'Apple Health' : 'Health Connect'}</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 40 }}>
        <View style={styles.heroRow}>
          <View style={[styles.heroIcon, { backgroundColor: 'rgba(255,78,91,0.13)' }]}>
            <Heart size={26} color={colors.danger2} strokeWidth={2.2} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ fontFamily: Fonts.serif, fontSize: 24, color: colors.ink }}>{status.enabled ? 'Connected' : 'Not connected'}</Text>
            <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 19, color: colors.mutedForeground, marginTop: 6 }}>
              {!status.available
                ? Platform.OS === 'ios'
                  ? 'HealthKit is only available on a physical iOS device.'
                  : 'Health Connect sync is coming soon on Android. Your logged food, workouts and weigh-ins already sync to your account.'
                
                : status.enabled
                  ? 'Syncs automatically when you open the app, and in the background when iOS allows it.'
                  : 'Turn on to sync steps, sleep and weight automatically when you open the app, and in the background when iOS allows it.'}
            </Text>
          </View>
        </View>

        {status.available && (
          <View style={[styles.card, { backgroundColor: colors.surface }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>Sync with Health</Text>
                <Text style={{ fontFamily: Fonts.sans, fontSize: 11.5, color: colors.mutedForeground, marginTop: 3 }}>Last synced {lastSyncFormatted}</Text>
              </View>
              <Switch
                value={status.enabled}
                onValueChange={handleToggle}
                trackColor={{ false: colors.surfaceInset, true: 'rgba(201,232,74,0.4)' }}
                thumbColor={status.enabled ? colors.progress : colors.mutedForeground}
              />
            </View>
            {status.enabled && (
              <View style={styles.syncRow}>
                <TouchableOpacity onPress={handleSync} disabled={syncing} style={[styles.syncBtn, { backgroundColor: 'rgba(201,232,74,0.13)' }]}>
                  {syncing && !resyncing ? <ActivityIndicator size="small" color={colors.progress} /> : <RefreshCw size={14} color={colors.progress} strokeWidth={2.4} />}
                  <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.progress }}>{syncing && !resyncing ? 'Syncing…' : 'Sync now'}</Text>
                </TouchableOpacity>
                <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                  <CircleCheckBig size={14} color={colors.progress} />
                  <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 11.5, color: colors.progress }}>{daysSynced} days synced</Text>
                </View>
              </View>
            )}
            {status.enabled && (
              <TouchableOpacity
                onPress={handleResync}
                disabled={syncing}
                accessibilityRole="button"
                accessibilityState={{ disabled: syncing, busy: resyncing }}
                style={[styles.syncBtn, styles.resyncBtn, { backgroundColor: colors.surfaceInset, opacity: syncing && !resyncing ? 0.5 : 1 }]}
              >
                {resyncing ? <ActivityIndicator size="small" color={colors.ink} /> : <History size={14} color={colors.ink} strokeWidth={2.4} />}
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>
                  {!resyncing ? `Re-sync last ${RESYNC_DAYS} days` : progress ? `Saving day ${progress.done + 1} of ${progress.total}…` : 'Reading Health…'}
                </Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        {noDataDays !== null && (
          <View style={[styles.warningCard, { backgroundColor: 'rgba(228,87,76,0.1)' }]}>
            <TriangleAlert size={15} color={colors.danger2} style={{ marginTop: 1 }} />
            <Text style={{ flex: 1, fontFamily: Fonts.sans, fontSize: 11.5, lineHeight: 18, color: colors.ink }}>
              Health returned no steps, calories, or heart rate for the last {noDataDays} days. iOS grants each data
              type separately — check Settings → Privacy & Security → Health → FitTrack Pro and make sure Steps,
              Active Energy, and Heart Rate are all turned on.
            </Text>
          </View>
        )}

        {status.enabled && (
          <>
            <View style={styles.sectionHeaderRow}><SectionLabel colors={colors}>Reading from Health</SectionLabel></View>
            <ListGroup colors={colors}>
              <ListRow colors={colors} chevron={false}
                icon={<Footprints size={17} color={colors.info} />} title="Steps" subtitle="Feeds your step target and rest-day calls"
                right={<Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{latest.steps?.toLocaleString() ?? '--'}</Text>} />
              <ListRow colors={colors} chevron={false}
                icon={<Flame size={17} color={colors.signal} />} title="Active calories" subtitle="Used to check your deficit against reality"
                right={<Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{latest.activeCalories ?? '--'}</Text>} />
              <ListRow colors={colors} chevron={false}
                icon={<Activity size={17} color={colors.danger2} />} title="Resting heart rate" subtitle="Early warning for under-recovery"
                right={<Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{latest.restingHeartRate ? `${latest.restingHeartRate} bpm` : '--'}</Text>} />
              <ListRow colors={colors} chevron={false}
                icon={<Moon size={17} color={colors.info} />} title="Sleep" subtitle="Time asleep, not just time in bed"
                right={<Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{latest.sleepHours ? `${latest.sleepHours} hr` : '--'}</Text>} />
              <ListRow colors={colors} chevron={false}
                icon={<Scale size={17} color={colors.progress} />} title="Body weight" subtitle="Smart-scale readings become your trend"
                right={<Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{latest.weight ? `${latest.weight} lb` : '--'}</Text>} />
              <ListRow colors={colors} chevron={false} isLast
                icon={<Percent size={17} color={colors.progress} />} title="Body fat" subtitle="Rides along with a smart-scale weigh-in"
                right={<Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>{latest.bodyFatPercent ? `${latest.bodyFatPercent}%` : '--'}</Text>} />
            </ListGroup>

            {history.length > 0 && (
              <>
                <View style={styles.sectionHeaderRow}><SectionLabel colors={colors}>Recent sync history</SectionLabel></View>
                <ListGroup colors={colors}>
                  {history.slice(0, 7).map((a, i) => (
                    <ListRow
                      key={a.date}
                      colors={colors}
                      chevron={false}
                      isLast={i === Math.min(history.length, 7) - 1}
                      title={new Date(a.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
                      subtitle={a.source === 'healthkit' ? 'From Health' : 'Manual entry'}
                      right={
                        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>
                          {a.steps.toLocaleString()} steps · {a.activeCalories} cal
                        </Text>
                      }
                    />
                  ))}
                </ListGroup>
              </>
            )}

            <View style={styles.sectionHeaderRow}><SectionLabel colors={colors}>Writing back to Health</SectionLabel></View>
            <ListGroup colors={colors}>
              {/* No workouts row: a watch (Garmin etc.) already writes those, so
                  sending ours too would count the calories twice. */}
              <ListRow colors={colors} chevron={false} isLast
                icon={<Utensils size={17} color={colors.mutedStrong} />} title="Nutrition" subtitle="Calories and macros you log here"
                right={<Switch value={foodWrite} onValueChange={handleFoodWriteToggle} disabled={backfilling} trackColor={{ false: colors.surfaceInset, true: 'rgba(201,232,74,0.4)' }} thumbColor={foodWrite ? colors.progress : colors.mutedForeground} />} />
            </ListGroup>
            {foodWrite && (
              <TouchableOpacity
                onPress={handleFoodBackfill}
                disabled={backfilling}
                accessibilityRole="button"
                accessibilityState={{ disabled: backfilling, busy: backfilling }}
                style={[styles.syncBtn, { justifyContent: 'center', backgroundColor: colors.surface }]}
              >
                {backfilling ? <ActivityIndicator size="small" color={colors.ink} /> : <History size={14} color={colors.ink} strokeWidth={2.4} />}
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink }}>
                  {backfilling ? 'Adding food…' : `Add food from the last ${FOOD_BACKFILL_DAYS} days`}
                </Text>
              </TouchableOpacity>
            )}
          </>
        )}

        <View style={[styles.privacyCard, { backgroundColor: colors.surface }]}>
          <Lock size={15} color={colors.mutedForeground} style={{ marginTop: 1 }} />
          <Text style={{ flex: 1, fontFamily: Fonts.sans, fontSize: 11.5, lineHeight: 18, color: colors.mutedForeground }}>
            Health data stays on your phone unless you're signed in, and is never used for anything except your own targets. Revoke access any time in Settings → Privacy & Security → Health.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  topBar: { flexDirection: 'row', alignItems: 'center', paddingTop: 56, paddingHorizontal: 20, paddingBottom: 8 },
  circleBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  heroRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 16, paddingHorizontal: 8, marginTop: 8 },
  heroIcon: { width: 52, height: 52, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: 18, padding: 18 },
  syncRow: { flexDirection: 'row', alignItems: 'center', gap: 10, borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.06)', marginTop: 15, paddingTop: 15 },
  syncBtn: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 14, paddingVertical: 9, borderRadius: 11 },
  resyncBtn: { justifyContent: 'center', marginTop: 10 },
  sectionHeaderRow: { marginTop: 8, marginBottom: 4 },
  privacyCard: { flexDirection: 'row', gap: 12, borderRadius: 16, padding: 16, marginTop: 8 },
  warningCard: { flexDirection: 'row', gap: 12, borderRadius: 16, padding: 16 },
});
