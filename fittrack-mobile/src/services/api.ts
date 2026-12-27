import type {
  UserProfile, WorkoutSession, PersonalRecord,
  FoodLogEntry, WeightEntry, DailyActivity,
  NutritionAdjustment, FoodItem, DateMove, ProfilePresence, ActivityLog,
} from '@fittrack/core';
import { getToken } from './auth-storage';
import { avatarImagePath, avatarUploadBody } from './avatar';

const API_BASE = __DEV__
  ? 'http://localhost:3000'
  : (process.env.EXPO_PUBLIC_API_URL ?? 'https://myfittrack.pro');

// A 401 means the stored token doesn't correspond to a valid session anymore
// (expired, or its user no longer exists) — retrying or surfacing it as a
// generic error just leaves the user stuck, so let whoever holds the auth
// state (useAuth) know to log them out and send them back to the login screen.
let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const token = await getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  // Retry with exponential backoff for network failures
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
      if (res.status === 401 && token) unauthorizedHandler?.();
      // Don't retry on client errors (4xx), only on server errors or network failures
      if (res.ok || (res.status >= 400 && res.status < 500)) return res;
      lastError = new Error(`Server error: ${res.status}`);
    } catch (e) {
      lastError = e instanceof Error ? e : new Error('Network request failed');
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, (attempt + 1) * 1000));
  }
  throw lastError ?? new Error('Request failed after retries');
}

async function throwIfNotOk(res: Response, fallback: string): Promise<void> {
  if (res.ok) return;
  const data = await res.json().catch(() => ({}));
  throw new Error(data.error || `${fallback} (${res.status})`);
}

// ==================== Auth ====================

export async function registerUser(name: string, email: string, password: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Registration failed');
  }
}

export interface SocialLoginResult {
  token: string;
  user: { id: string; name: string; email: string; image?: string };
  isNewUser?: boolean;
  linked?: boolean;
}

/** Native Apple/Google sign-in: server verifies the provider token. */
export async function loginWithSocial(
  provider: 'apple' | 'google',
  identityToken: string,
  name?: string,
): Promise<SocialLoginResult> {
  const res = await fetch(`${API_BASE}/api/auth/social`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, identityToken, name }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Sign-in failed. Please try again.');
  }
  return res.json() as Promise<SocialLoginResult>;
}

export async function loginWithCredentials(email: string, password: string) {
  const res = await fetch(`${API_BASE}/api/auth/mobile-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Login failed');
  }
  return res.json() as Promise<{ token: string; user: { id: string; name: string; email: string; image?: string } }>;
}

export interface PasswordResetRequestResult {
  /** False when the server has no email provider configured: no code was sent. */
  configured: boolean;
  message: string;
}

/**
 * Ask the server to email a 6-digit password-reset code. The response is the
 * same whether or not the account exists; `configured: false` means reset
 * email is not set up yet and the UI must say so instead of "check your inbox".
 */
export async function requestPasswordReset(email: string): Promise<PasswordResetRequestResult> {
  const res = await fetch(`${API_BASE}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not request a reset code. Please try again.');
  return { configured: data.configured === true, message: data.message ?? '' };
}

export async function resetPassword(email: string, code: string, newPassword: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/auth/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code, newPassword }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Could not reset your password. Please try again.');
  }
}

/**
 * Permanently delete the signed-in account and all its data. No retries:
 * if the first attempt deleted the account but the response was lost, a
 * retry would 401 and read as failure. Extra headers carry the analytics
 * opt-out choice for the server's account_deleted event.
 */
export async function deleteAccount(extraHeaders: Record<string, string> = {}): Promise<void> {
  const token = await getToken();
  const res = await fetch(`${API_BASE}/api/account`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Could not delete your account. Please try again.');
  }
}

// ==================== Profile ====================

// A brand-new or skipped-setup account has no FitnessProfile row yet.
// That state is shown honestly (finish-setup prompt, no targets) — there
// is deliberately no default profile to fall back to: rendering and
// saving one fabricated a 25-year-old man, suppressed onboarding for
// good, and presented targets computed from a fictional body as the
// user's own (audit findings #1 and #10). See setup-state in
// @fittrack/core for the shared no-profile rules.
export async function getUserProfile(): Promise<UserProfile | undefined> {
  const res = await apiFetch('/api/fitness/profile');
  if (!res.ok) return undefined;
  const data = await res.json();
  return data ?? undefined;
}

export interface ProfileState {
  presence: ProfilePresence;
  profile: UserProfile | undefined;
}

// getUserProfile() with the distinction screens need: 'missing' (no row —
// show the finish-setup prompt and the no-target state) versus 'unknown'
// (fetch failed — show neither; an existing user offline must not be
// told to set up again). Never throws.
export async function getUserProfileState(): Promise<ProfileState> {
  try {
    const res = await apiFetch('/api/fitness/profile');
    if (!res.ok) return { presence: 'unknown', profile: undefined };
    const data = await res.json().catch(() => undefined);
    if (data === null) return { presence: 'missing', profile: undefined };
    if (data && typeof data === 'object') return { presence: 'exists', profile: data as UserProfile };
    return { presence: 'unknown', profile: undefined };
  } catch {
    return { presence: 'unknown', profile: undefined };
  }
}

// Whether a FitnessProfile row exists, for the onboarding gate. Unlike
// getUserProfile() this separates "no profile yet" (brand-new account) from
// "could not tell" (offline/server error), so an existing user is never
// dropped into onboarding by a failed fetch. No retries: this runs at
// launch, and 'unknown' simply defers the check to the next launch.
export async function fetchProfilePresence(): Promise<'exists' | 'missing' | 'unknown'> {
  try {
    const token = await getToken();
    if (!token) return 'unknown';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${API_BASE}/api/fitness/profile`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!res.ok) return 'unknown';
      const data = await res.json().catch(() => undefined);
      if (data === null) return 'missing';
      if (data && typeof data === 'object') return 'exists';
      return 'unknown';
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return 'unknown';
  }
}

// Creates or replaces the profile. Onboarding's plan step is the only
// caller that may create one, from answers the user actually gave.
export async function saveUserProfile(profile: Partial<UserProfile>): Promise<void> {
  const res = await apiFetch('/api/fitness/profile', {
    method: 'PUT',
    body: JSON.stringify(profile),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Could not save profile (${res.status})`);
  }
}

// The only save profile sub-screens (Units, Split, Coach mode, …) may
// use: it updates a profile that already exists on the server and
// refuses anything else, so a toggle before setup can never create a
// fictional profile. Those screens show the finish-setup prompt instead.
export async function saveExistingProfile(
  profile: UserProfile | null | undefined,
  next: UserProfile,
): Promise<void> {
  // Mirrors canUpdateExistingProfile in @fittrack/core (kept inline so
  // this file needs no core value import): only a server profile, which
  // has an id, may be updated.
  if (!profile?.id) {
    throw new Error('Finish setup before changing profile settings.');
  }
  await saveUserProfile({ ...next, id: profile.id });
}

// ==================== Workouts ====================

function parseWorkoutSession(raw: Record<string, unknown>): WorkoutSession {
  return {
    ...raw,
    exercises: typeof raw.exercises === 'string' ? JSON.parse(raw.exercises as string) : raw.exercises,
  } as unknown as WorkoutSession;
}

export async function getRecentWorkouts(limit = 20): Promise<WorkoutSession[]> {
  const res = await apiFetch(`/api/fitness/workouts?limit=${limit}`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.map(parseWorkoutSession);
}

export async function getWorkoutById(sessionId: string): Promise<WorkoutSession | undefined> {
  const res = await apiFetch(`/api/fitness/workouts?sessionId=${sessionId}`);
  if (!res.ok) return undefined;
  const data = await res.json();
  return data ? parseWorkoutSession(data) : undefined;
}

export async function saveWorkout(session: WorkoutSession): Promise<void> {
  const res = await apiFetch('/api/fitness/workouts', {
    method: 'POST',
    body: JSON.stringify(session),
  });
  await throwIfNotOk(res, 'Could not save workout');
}

// The server decides what happens if that day is taken; `moves` lists every
// workout whose date changed. Safe to repeat: a second call changes nothing.
export async function rescheduleWorkout(
  sessionId: string,
  date: string,
  today: string,
): Promise<{ mode: 'unchanged' | 'move' | 'swap' | 'stack'; moves: DateMove[] }> {
  const res = await apiFetch('/api/fitness/workouts', {
    method: 'PATCH',
    body: JSON.stringify({ sessionId, date, today }),
  });
  await throwIfNotOk(res, 'Could not move workout');
  return res.json();
}

export async function deleteWorkout(sessionId: string): Promise<void> {
  const res = await apiFetch(`/api/fitness/workouts?sessionId=${sessionId}`, { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not delete workout');
}

export async function generateWorkout(): Promise<WorkoutSession | undefined> {
  const res = await apiFetch('/api/fitness/workouts/generate', { method: 'POST' });
  if (!res.ok) return undefined;
  return parseWorkoutSession(await res.json());
}

export async function generateWeekWorkouts(): Promise<WorkoutSession[]> {
  const res = await apiFetch('/api/fitness/workouts/generate-week', { method: 'POST' });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data.map(parseWorkoutSession) : [];
}

// ==================== Personal Records ====================

export async function getPersonalRecords(exerciseId?: string): Promise<PersonalRecord[]> {
  const params = exerciseId ? `?exerciseId=${exerciseId}` : '';
  const res = await apiFetch(`/api/fitness/personal-records${params}`);
  if (!res.ok) return [];
  return res.json();
}

export async function savePersonalRecord(record: Omit<PersonalRecord, 'id'>): Promise<void> {
  const res = await apiFetch('/api/fitness/personal-records', {
    method: 'POST',
    body: JSON.stringify(record),
  });
  await throwIfNotOk(res, 'Could not save personal record');
}

// ==================== Nutrition ====================

export async function getFoodLogByDate(date: string): Promise<FoodLogEntry[]> {
  const res = await apiFetch(`/api/fitness/food-log?date=${date}`);
  if (!res.ok) return [];
  return res.json();
}

export async function getFoodLogByDateRange(startDate: string, endDate: string): Promise<FoodLogEntry[]> {
  const res = await apiFetch(`/api/fitness/food-log?startDate=${startDate}&endDate=${endDate}`);
  if (!res.ok) return [];
  return res.json();
}

// Unlike getFoodLogByDateRange, doesn't pass off a failure as an empty log.
export async function getFoodLogByDateRangeOrThrow(startDate: string, endDate: string): Promise<FoodLogEntry[]> {
  const res = await apiFetch(`/api/fitness/food-log?startDate=${startDate}&endDate=${endDate}`);
  await throwIfNotOk(res, 'Could not load food log');
  return res.json();
}

// Screens should use food-log.ts for these three, which also updates Apple Health.
// Null if it was saved but the reply couldn't be read.
export async function addFoodLogEntry(entry: Omit<FoodLogEntry, 'id'>): Promise<FoodLogEntry | null> {
  const res = await apiFetch('/api/fitness/food-log', {
    method: 'POST',
    body: JSON.stringify(entry),
  });
  await throwIfNotOk(res, 'Could not log food');
  return res.json().catch(() => null);
}

export async function deleteFoodLogEntry(id: string): Promise<void> {
  const res = await apiFetch(`/api/fitness/food-log?id=${id}`, { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not delete food entry');
}

export async function updateFoodLogEntry(id: string, patch: Partial<Omit<FoodLogEntry, 'id'>>): Promise<void> {
  const res = await apiFetch('/api/fitness/food-log', {
    method: 'PUT',
    body: JSON.stringify({ id, ...patch }),
  });
  await throwIfNotOk(res, 'Could not update food entry');
}

// Move one item, or a whole meal, to another slot the same day (item 26).
// Screens should use food-log.ts, which also updates Apple Health.
export async function moveFoodLogEntries(
  move: { entryId: string; toMeal: FoodLogEntry['meal'] }
    | { fromMeal: FoodLogEntry['meal']; date: string; toMeal: FoodLogEntry['meal'] },
): Promise<{ moved: number }> {
  const res = await apiFetch('/api/fitness/food-log', {
    method: 'PATCH',
    body: JSON.stringify(move),
  });
  await throwIfNotOk(res, 'Could not move food');
  return res.json();
}

export interface AnalyzedFoodItem {
  name: string;
  servingDescription: string;
  servingSizeG: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  confidence: 'high' | 'medium' | 'low';
}

export async function analyzeFoodPhoto(
  base64Image: string,
  mediaType: string,
  description?: string,
): Promise<{ items: AnalyzedFoodItem[]; notes?: string }> {
  const res = await apiFetch('/api/fitness/food-log/analyze-photo', {
    method: 'POST',
    body: JSON.stringify({ image: base64Image, mediaType, description }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Photo analysis failed.');
  }
  return res.json();
}

export async function analyzeFoodText(description: string): Promise<{ items: AnalyzedFoodItem[]; notes?: string }> {
  const res = await apiFetch('/api/fitness/food-log/analyze-text', {
    method: 'POST',
    body: JSON.stringify({ description }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Could not analyze that description.');
  }
  return res.json();
}

export async function getRecentFoods(meal?: string, limit = 10): Promise<FoodItem[]> {
  const params = new URLSearchParams({ limit: String(limit), ...(meal ? { meal } : {}) });
  const res = await apiFetch(`/api/fitness/food-log/recent?${params.toString()}`);
  if (!res.ok) return [];
  return res.json();
}

// ==================== Weight ====================

export async function getWeightEntries(limit = 90): Promise<WeightEntry[]> {
  const res = await apiFetch(`/api/fitness/weight?limit=${limit}`);
  if (!res.ok) return [];
  return res.json();
}

export async function addWeightEntry(entry: Omit<WeightEntry, 'id'>): Promise<void> {
  const res = await apiFetch('/api/fitness/weight', {
    method: 'POST',
    body: JSON.stringify(entry),
  });
  await throwIfNotOk(res, 'Could not save weigh-in');
}

// ==================== Progress Photos ====================

export type ProgressPhotoAngle = 'front' | 'side' | 'back';

export interface ProgressPhoto {
  id: string;
  date: string;
  angle: ProgressPhotoAngle;
  createdAt: string;
}

export async function getProgressPhotos(date?: string): Promise<ProgressPhoto[]> {
  const res = await apiFetch(`/api/fitness/progress-photos${date ? `?date=${date}` : ''}`);
  if (!res.ok) return [];
  return res.json();
}

export async function uploadProgressPhoto(
  date: string,
  angle: ProgressPhotoAngle,
  base64Image: string,
  mediaType: string,
): Promise<ProgressPhoto> {
  const res = await apiFetch('/api/fitness/progress-photos', {
    method: 'POST',
    body: JSON.stringify({ date, angle, image: base64Image, mediaType }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Could not save photo.');
  }
  return res.json();
}

export async function deleteProgressPhoto(id: string): Promise<void> {
  const res = await apiFetch(`/api/fitness/progress-photos?id=${id}`, { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not delete photo');
}

// Authenticated image fetch — the API route requires a Bearer token, and
// RN's <Image> supports that via source.headers, but it needs the raw
// token, not the apiFetch wrapper (which returns a Response, not a URI).
export async function getProgressPhotoImageSource(id: string): Promise<{ uri: string; headers: Record<string, string> }> {
  const token = await getToken();
  return {
    uri: `${API_BASE}/api/fitness/progress-photos/${id}/image`,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  };
}

// ==================== Avatar ====================

// Throws on failure, so "couldn't check" isn't mistaken for "no picture".
export async function getAvatarVersion(): Promise<string | null> {
  const res = await apiFetch('/api/fitness/avatar');
  await throwIfNotOk(res, 'Could not load profile photo');
  return (await res.json()).version;
}

export async function uploadAvatar(base64Jpeg: string): Promise<string> {
  const res = await apiFetch('/api/fitness/avatar', {
    method: 'POST',
    body: JSON.stringify(avatarUploadBody(base64Jpeg)),
  });
  await throwIfNotOk(res, 'Could not save photo');
  return (await res.json()).version;
}

export async function deleteAvatar(): Promise<void> {
  const res = await apiFetch('/api/fitness/avatar', { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not remove photo');
}

export async function getAvatarImageSource(version: string): Promise<{ uri: string; headers: Record<string, string> }> {
  const token = await getToken();
  return {
    uri: `${API_BASE}${avatarImagePath(version)}`,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  };
}

// ==================== Coach chat ====================

// The server saves each exchange as it answers, so there is nothing to save here.
export async function getCoachThread(): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
  const res = await apiFetch('/api/chat');
  await throwIfNotOk(res, 'Could not load your conversation');
  return (await res.json()).messages;
}

export async function clearCoachThread(): Promise<void> {
  const res = await apiFetch('/api/chat', { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not clear your conversation');
}

// ==================== AI access (read-only MCP) ====================

export const MCP_SERVER_URL = `${API_BASE}/api/mcp/readonly`;

export interface McpTokenInfo {
  createdAt: string;
  lastUsedAt: string | null;
  timezone: string;
}

// Throws on failure, so "couldn't check" isn't mistaken for "no token".
export async function getMcpToken(): Promise<McpTokenInfo | null> {
  const res = await apiFetch('/api/fitness/mcp-token');
  await throwIfNotOk(res, 'Could not check AI access');
  return (await res.json()).token;
}

// Replaces any existing token. The server never shows this value again. It dates
// everything in the phone's timezone, which it has no other way to know.
export async function createMcpToken(): Promise<string> {
  const res = await apiFetch('/api/fitness/mcp-token', {
    method: 'POST',
    body: JSON.stringify({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  });
  await throwIfNotOk(res, 'Could not create a token');
  return (await res.json()).token;
}

export async function revokeMcpToken(): Promise<void> {
  const res = await apiFetch('/api/fitness/mcp-token', { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not revoke the token');
}

// ==================== Activities ====================

export async function getDailyActivities(limit = 90): Promise<DailyActivity[]> {
  const res = await apiFetch(`/api/fitness/activities?limit=${limit}`);
  if (!res.ok) return [];
  return res.json();
}

// Throws rather than returning [] on failure, so "couldn't check" is never
// mistaken for "nothing there".
export async function getDailyActivitiesByDateRange(startDate: string, endDate: string): Promise<DailyActivity[]> {
  const res = await apiFetch(`/api/fitness/activities?startDate=${startDate}&endDate=${endDate}&limit=366`);
  await throwIfNotOk(res, 'Could not load activities');
  return res.json();
}

export async function saveDailyActivity(data: {
  date: string;
  steps: number;
  activeCalories: number;
  restingHeartRate?: number;
  sleepHours?: number | null; // null clears the saved value
  source?: string;
}): Promise<void> {
  const res = await apiFetch('/api/fitness/activities', {
    method: 'POST',
    body: JSON.stringify(data),
  });
  await throwIfNotOk(res, 'Could not save activity');
}

// ==================== Off-plan activities ====================

// Exercise done outside the plan (a swim instead of a run), logged by hand
// or imported from Apple Health. The server decides dedupe and whether it
// stands in for planned cardio; `acknowledgement` is the line to show.
export interface LoggedActivityResult {
  activity: ActivityLog;
  offPlan: boolean;
  acknowledgement: string;
  satisfiedSessionId: string | null;
  duplicate: boolean;
}

export async function getActivityLogs(startDate: string, endDate: string): Promise<ActivityLog[]> {
  const res = await apiFetch(`/api/fitness/activity-logs?startDate=${startDate}&endDate=${endDate}`);
  if (!res.ok) return [];
  return res.json();
}

export async function logActivity(input: Omit<ActivityLog, 'id' | 'createdAt'>): Promise<LoggedActivityResult> {
  const res = await apiFetch('/api/fitness/activity-logs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  await throwIfNotOk(res, 'Could not log activity');
  return res.json();
}

// Apple Health import. Returns only the newly created logs, so the caller
// can count/track those and ignore re-sync duplicates.
export async function importActivityLogs(
  inputs: Omit<ActivityLog, 'id' | 'createdAt'>[],
): Promise<{ created: LoggedActivityResult[]; duplicates: number }> {
  if (inputs.length === 0) return { created: [], duplicates: 0 };
  const res = await apiFetch('/api/fitness/activity-logs', {
    method: 'POST',
    body: JSON.stringify({ activities: inputs }),
  });
  await throwIfNotOk(res, 'Could not import activities');
  return res.json();
}

export async function deleteActivityLog(id: string): Promise<void> {
  const res = await apiFetch(`/api/fitness/activity-logs?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not delete activity');
}

// ==================== Nutrition Adjustments ====================

export async function getNutritionAdjustments(): Promise<NutritionAdjustment[]> {
  const res = await apiFetch('/api/fitness/nutrition-adjustments');
  if (!res.ok) return [];
  return res.json();
}

// ==================== Push Tokens ====================

export async function registerPushToken(token: string, platform = 'ios'): Promise<void> {
  const res = await apiFetch('/api/fitness/push-tokens', {
    method: 'POST',
    body: JSON.stringify({ token, platform }),
  });
  await throwIfNotOk(res, 'Could not register push token');
}

export async function removePushToken(token: string): Promise<void> {
  const res = await apiFetch(`/api/fitness/push-tokens?token=${encodeURIComponent(token)}`, {
    method: 'DELETE',
  });
  await throwIfNotOk(res, 'Could not remove push token');
}

// ==================== Notification Preferences ====================

export interface NotificationPrefs {
  enabled: boolean;
  workoutReminder: boolean;
  workoutReminderHour: number;
  workoutReminderMinute: number;
  breakfastReminder: boolean;
  breakfastHour: number;
  breakfastMinute: number;
  lunchReminder: boolean;
  lunchHour: number;
  lunchMinute: number;
  dinnerReminder: boolean;
  dinnerHour: number;
  dinnerMinute: number;
  weighInReminder: boolean;
  weighInDay: number;
  weighInHour: number;
  weighInMinute: number;
  quietHoursEnabled: boolean;
  quietHoursStart: number;
  quietHoursEnd: number;
}

export async function getNotificationPreferences(): Promise<NotificationPrefs> {
  const res = await apiFetch('/api/fitness/notification-preferences');
  if (!res.ok) {
    // Return defaults on error
    return {
      enabled: true, workoutReminder: true, workoutReminderHour: 9, workoutReminderMinute: 0,
      breakfastReminder: true, breakfastHour: 8, breakfastMinute: 0,
      lunchReminder: true, lunchHour: 12, lunchMinute: 0,
      dinnerReminder: true, dinnerHour: 18, dinnerMinute: 0,
      weighInReminder: true, weighInDay: 1, weighInHour: 8, weighInMinute: 0,
      quietHoursEnabled: false, quietHoursStart: 22, quietHoursEnd: 7,
    };
  }
  return res.json();
}

export async function saveNotificationPreferences(prefs: Partial<NotificationPrefs>): Promise<void> {
  const res = await apiFetch('/api/fitness/notification-preferences', {
    method: 'PUT',
    body: JSON.stringify(prefs),
  });
  await throwIfNotOk(res, 'Could not save notification preferences');
}

// ==================== Transformation Challenge ====================

export interface TransformationChallenge {
  id: string;
  startDate: string;
  startWeightLbs: number;
  targetWeightLbs: number;
  currentWeek: number;
  isActive: boolean;
  weeklyData: Array<{
    week: number;
    endWeight?: number;
    avgDailySteps?: number;
    workoutsCompleted?: number;
    workoutsTargeted?: number;
    foodComplianceDays?: number;
    notes?: string;
  }>;
}

export async function getTransformationChallenge(): Promise<TransformationChallenge | null> {
  const res = await apiFetch('/api/fitness/transformation-challenge');
  if (!res.ok) return null;
  return res.json();
}

export async function startTransformationChallenge(targetWeightLbs?: number): Promise<TransformationChallenge> {
  const res = await apiFetch('/api/fitness/transformation-challenge', {
    method: 'POST',
    body: JSON.stringify({ targetWeightLbs }),
  });
  if (!res.ok) throw new Error('Failed to start challenge');
  return res.json();
}

export async function updateTransformationChallenge(data: {
  currentWeek?: number;
  isActive?: boolean;
  weeklyCheckIn?: {
    week: number;
    endWeight?: number;
    avgDailySteps?: number;
    workoutsCompleted?: number;
    workoutsTargeted?: number;
    foodComplianceDays?: number;
    notes?: string;
  };
}): Promise<TransformationChallenge> {
  const res = await apiFetch('/api/fitness/transformation-challenge', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to update challenge');
  return res.json();
}

export async function endTransformationChallenge(): Promise<void> {
  const res = await apiFetch('/api/fitness/transformation-challenge', { method: 'DELETE' });
  await throwIfNotOk(res, 'Could not end challenge');
}

// ==================== Data Export ====================

export type ExportSection = 'meals' | 'workouts' | 'weighins';

export async function exportData(opts: {
  format: 'csv' | 'json';
  range: '90' | 'all';
  sections: ExportSection[];
}): Promise<{ content: string; filename: string; mimeType: string }> {
  const params = new URLSearchParams({ format: opts.format, range: opts.range, sections: opts.sections.join(',') });
  const res = await apiFetch(`/api/fitness/export?${params.toString()}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Export failed.');
  }
  const content = await res.text();
  const disposition = res.headers.get('content-disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  const filename = match?.[1] ?? `fittrack-export.${opts.format}`;
  const mimeType = res.headers.get('content-type') ?? (opts.format === 'json' ? 'application/json' : 'text/csv');
  return { content, filename, mimeType };
}

// ==================== USDA Food Search ====================

export async function searchUSDAFoods(query: string): Promise<FoodItem[]> {
  if (query.length < 2) return [];
  const res = await apiFetch(`/api/food-search?q=${encodeURIComponent(query)}`);
  if (!res.ok) return [];
  return res.json();
}

export async function getFoodByBarcode(code: string): Promise<FoodItem | null> {
  const res = await apiFetch(`/api/food-barcode?code=${encodeURIComponent(code)}`);
  if (!res.ok) return null;
  return res.json();
}

// ==================== Tester feedback ====================

export interface FeedbackPayload {
  category: 'bug' | 'idea' | 'other';
  message: string;
  source: 'profile' | 'shake' | 'survey';
  screen?: string;
  platform?: string;
  appVersion?: string;
  buildNumber?: string;
  screenshot?: { image: string; mediaType: 'image/jpeg' | 'image/png' };
}

export async function submitFeedback(
  payload: FeedbackPayload,
  headers: Record<string, string> = {},
): Promise<{ id: string }> {
  const res = await apiFetch('/api/feedback', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  await throwIfNotOk(res, 'Could not send feedback');
  return res.json() as Promise<{ id: string }>;
}
