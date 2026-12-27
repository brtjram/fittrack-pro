import { activityAnalyticsProps, shiftDate, type ActivityLog } from '@fittrack/core';
import * as api from './api';
import { track } from './analytics';

// Imports Apple Health workouts as activity logs during a Health sync.
// The server dedupes (same session logged by hand, or already imported), so
// re-syncing is safe. Only newly created logs from the last week are tracked
// in analytics — a 60-day re-sync backfill shouldn't flood the event.
export async function importHealthKitActivities(
  activities: Omit<ActivityLog, 'id' | 'createdAt'>[],
): Promise<void> {
  const { created } = await api.importActivityLogs(activities);
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const since = shiftDate(todayStr, -6);
  for (const result of created) {
    if (result.activity.date >= since) {
      track('activity_logged', activityAnalyticsProps(result.activity, result.offPlan));
    }
  }
}
