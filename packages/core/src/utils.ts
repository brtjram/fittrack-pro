// Date-only strings ("YYYY-MM-DD") parse as UTC midnight with `new Date`,
// rolling back a day behind UTC. Parse the parts into local time instead.
export function parseDateOnly(dateStr: string): Date {
  const [year, month, day] = dateStr.split('T')[0].split('-').map(Number);
  return new Date(year, month - 1, day);
}

export function formatDate(date: string | Date): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatDateShort(date: string | Date): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function toDateString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function roundTo(num: number, decimals: number): number {
  return Math.round(num * Math.pow(10, decimals)) / Math.pow(10, decimals);
}

export function generateId(): string {
  return crypto.randomUUID();
}

export function getWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

export function movingAverage(values: number[], window: number): number {
  if (values.length === 0) return 0;
  const slice = values.slice(-window);
  return slice.reduce((sum, v) => sum + v, 0) / slice.length;
}

// Single source of truth for "current weight" — without it, screens that
// read different fields (a one-time onboarding value vs. the live weigh-in
// log) can disagree. HealthKit syncs and manual weigh-ins both write through
// the same weigh-in log (see mobile healthkit.ts syncWeight / WeighInScreen),
// and the server mirrors whichever one landed most recently back onto the
// profile (see src/app/api/fitness/weight/route.ts), so the latest log entry
// is always the freshest number. The profile value is only a fallback for a
// user who hasn't logged a weigh-in yet.
export function resolveCurrentWeight(
  weightEntries: { date: string; weightLbs: number }[],
  fallbackLbs?: number | null,
): number | null {
  if (weightEntries.length === 0) return fallbackLbs ?? null;
  const latest = weightEntries.reduce((a, b) => (b.date > a.date ? b : a));
  return latest.weightLbs;
}

// Recent weight trend in lb/week, signed (negative = losing). Compares the
// latest weigh-in with the one 7 entries back (or the oldest available) and
// normalizes by the actual days between them — entries aren't necessarily
// daily, so an entry count can't stand in for a week. Returns null when the
// span is under 7 days: too short to extrapolate without amplifying normal
// day-to-day water-weight swings.
export function weeklyRate(entries: { date: string; weightLbs: number }[]): number | null {
  if (entries.length < 2) return null;
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date));
  const latest = sorted[sorted.length - 1];
  const baseline = sorted[Math.max(0, sorted.length - 8)];
  // Date-only strings parse as UTC, so DST changes can't skew the day count.
  const days = (Date.parse(latest.date.slice(0, 10)) - Date.parse(baseline.date.slice(0, 10))) / 86400000;
  if (!(days >= 7)) return null;
  return ((latest.weightLbs - baseline.weightLbs) / days) * 7;
}

// Body fat only rides along with a weigh-in on days a smart scale actually
// measured it (see healthkit.ts syncHealthKitToServer), so the most recent
// weight entry frequently has no bodyFatPercent even though an earlier one
// does. Showing "--" whenever *today's* row happens to lack it would make a
// real, still-current reading look like it vanished — same class of bug
// resolveCurrentWeight exists to avoid, just for the body-fat field instead
// of weight itself.
export function resolveLatestBodyFat(
  weightEntries: { date: string; bodyFatPercent?: number | null }[],
): number | null {
  const withBodyFat = weightEntries.filter((w) => w.bodyFatPercent != null);
  if (withBodyFat.length === 0) return null;
  const latest = withBodyFat.reduce((a, b) => (b.date > a.date ? b : a));
  return latest.bodyFatPercent ?? null;
}
