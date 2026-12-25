import type { WorkoutSession, WorkoutExercise, UserProfile, DailyActivity, FoodLogEntry } from '../types';
import { getExerciseById } from '../data/exercises';
import { calculateBMR, calculateMacroTargets } from './macro-calculator';
import { shiftDate, MIN_LOGGED_SHARE_OF_BMR } from './energy-balance';
import { COMPOUND_INCREMENT, ISOLATION_INCREMENT, FAILURE_WEIGHT_REDUCTION } from './progressive-overload';

// "Am I progressively overloading?", per exercise.
//
// Looks at the last 3-4 sessions of an exercise and compares the best of the
// latest two with the best of the one or two before them. Taking the best of
// two means one bad day isn't called a regression.
//  - Top set (estimated 1RM) up at least 0.5%: progressing.
//  - Top set level, but total volume up at least 5%: progressing.
//  - Top set down at least 2.5%: regressing.
//  - Anything between: plateau.
// Planned deload weeks are left out, or every one would look like a regression.

export const OVERLOAD_WINDOW = 4;
export const OVERLOAD_MIN_SESSIONS = 3;
const LOOKBACK_DAYS = 84;
const STALE_DAYS = 28;
const TOP_SET_GAIN = 0.005;
const TOP_SET_LOSS = 0.025;
const VOLUME_GAIN = 0.05;
// Bodyweight sets are logged as 0 lb (or just the added weight), so reps need
// something to multiply. Only changes over time are used, never this number.
const NOMINAL_BODYWEIGHT_LB = 150;

export type OverloadStatus = 'progressing' | 'plateau' | 'regressing' | 'insufficient';

export interface OverloadSession {
  date: string;
  weight: number; // top set; 0 = bodyweight
  reps: number;
  targetReps: number;
  volume: number; // lb lifted, or total reps for bodyweight without added weight
  hitAllTargets: boolean;
}

export interface OverloadReadout {
  exerciseId: string;
  exerciseName: string;
  isMainLift: boolean; // compound
  status: OverloadStatus;
  sessions: OverloadSession[]; // the ones compared, oldest first
  reason: string;
  nextStep: string;
}

interface ScoredSession extends OverloadSession {
  topScore: number;
  volumeScore: number;
}

const formatSet = (weight: number, reps: number) => (weight > 0 ? `${weight} lb × ${reps}` : `${reps} reps`);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function scoreSession(date: string, entries: WorkoutExercise[], usesBodyweight: boolean): ScoredSession | null {
  const all = entries.flatMap((e) => e.sets);
  const done = all
    .filter((s) => s.completed)
    // Ticking a set off without typing anything means it was done as planned.
    .map((s) => ({ weight: s.actualWeight ?? s.targetWeight, reps: s.actualReps ?? s.targetReps, targetReps: s.targetReps, targetWeight: s.targetWeight }))
    // 0 lb on a barbell is a cleared field, not a set.
    .filter((s) => s.reps > 0 && (s.weight > 0 || (usesBodyweight && s.weight === 0)));
  if (done.length === 0) return null;

  const load = (s: { weight: number }) => s.weight + (usesBodyweight ? NOMINAL_BODYWEIGHT_LB : 0);
  const oneRM = (s: { weight: number; reps: number }) => load(s) * (1 + s.reps / 30);
  const top = done.reduce((best, s) => (oneRM(s) > oneRM(best) ? s : best));
  const sum = (value: (s: (typeof done)[number]) => number) => done.reduce((total, s) => total + value(s), 0);
  return {
    date,
    weight: top.weight,
    reps: top.reps,
    targetReps: top.targetReps,
    volume: Math.round(done.some((s) => s.weight > 0) ? sum((s) => s.weight * s.reps) : sum((s) => s.reps)),
    hitAllTargets: done.length === all.length && done.every((s) => s.reps >= s.targetReps && s.weight >= s.targetWeight),
    topScore: oneRM(top),
    volumeScore: sum((s) => load(s) * s.reps),
  };
}

function readExercise(exerciseId: string, exerciseName: string, history: ScoredSession[], today: string): OverloadReadout {
  const info = getExerciseById(exerciseId);
  const isMainLift = info?.type === 'compound';
  const increment = info?.type === 'isolation' ? ISOLATION_INCREMENT : COMPOUND_INCREMENT;
  const window = history.slice(-OVERLOAD_WINDOW);
  const latest = window[window.length - 1];
  const result = (status: OverloadStatus, reason: string, nextStep: string): OverloadReadout => ({
    exerciseId, exerciseName, isMainLift, status, reason, nextStep,
    sessions: window.map(({ date, weight, reps, targetReps, volume, hitAllTargets }) =>
      ({ date, weight, reps, targetReps, volume, hitAllTargets })),
  });

  const daysSince = Math.round((Date.parse(today) - Date.parse(latest.date)) / 86400000);
  if (daysSince > STALE_DAYS) {
    return result('insufficient', `Last trained ${Math.floor(daysSince / 7)} weeks ago, too long to call a trend.`,
      `Start back at or a little below ${formatSet(latest.weight, latest.reps)}.`);
  }
  if (window.length < OVERLOAD_MIN_SESSIONS) {
    const missing = OVERLOAD_MIN_SESSIONS - window.length;
    return result('insufficient', `${plural(window.length, 'session')} logged. ${missing} more to see a trend.`,
      `Match or beat ${formatSet(latest.weight, latest.reps)} next time.`);
  }

  const before = window.slice(0, -2);
  const recent = window.slice(-2);
  const best = (sessions: ScoredSession[]) => sessions.reduce((a, b) => (b.topScore >= a.topScore ? b : a));
  const maxVolume = (sessions: ScoredSession[]) => Math.max(...sessions.map((s) => s.volumeScore));
  const bestBefore = best(before);
  const bestRecent = best(recent);
  const topChange = bestRecent.topScore / bestBefore.topScore - 1;
  const volumeChange = maxVolume(recent) / maxVolume(before) - 1;
  const top = formatSet(bestRecent.weight, bestRecent.reps);
  const topBefore = formatSet(bestBefore.weight, bestBefore.reps);

  // Same rule the workout generator uses to raise the planned weight.
  const readyForMore = recent.every((s) => s.hitAllTargets);
  const more = bestRecent.weight > 0
    ? `Add ${increment} lb: ${formatSet(bestRecent.weight + increment, bestRecent.targetReps)}.`
    : `Add a rep: aim for ${bestRecent.reps + 1}.`;
  const addRep = bestRecent.weight > 0
    ? `Stay at ${bestRecent.weight} lb and add a rep: aim for ${bestRecent.reps + 1}.`
    : `Add a rep: aim for ${bestRecent.reps + 1}.`;
  const lighter = Math.floor((bestRecent.weight * (1 - FAILURE_WEIGHT_REDUCTION)) / increment) * increment;
  const deload = lighter > 0
    ? `Deload: drop to ${formatSet(lighter, bestRecent.targetReps)} next session, then build back up.`
    : 'Deload: do one set fewer next session, then build back up.';

  if (topChange <= -TOP_SET_LOSS) {
    return result('regressing', `Top set fell from ${topBefore} to ${top}, two sessions in a row below your earlier best.`, deload);
  }

  const topIsUp = topChange >= TOP_SET_GAIN;
  if (topIsUp || volumeChange >= VOLUME_GAIN) {
    const reason = topIsUp
      ? `Top set went from ${topBefore} to ${top}.`
      : `Top set is level at ${top}, but total volume is up ${Math.round(volumeChange * 100)}%.`;
    if (readyForMore) return result('progressing', reason, more);
    if (latest.topScore <= bestRecent.topScore * (1 - TOP_SET_LOSS)) {
      return result('progressing', reason, `Last session dipped. Match ${top} before adding anything.`);
    }
    if (latest.hitAllTargets && latest.weight > 0) {
      return result('progressing', reason, `Hit every set at ${formatSet(latest.weight, latest.targetReps)} once more, then add ${increment} lb.`);
    }
    return result('progressing', reason, addRep);
  }

  const reason = `No real gain over your last ${window.length} sessions. Best recent top set: ${top}.`;
  if (readyForMore) return result('plateau', reason, more);
  // Short of the planned reps a full window running: more effort isn't the fix.
  if (window.length === OVERLOAD_WINDOW && window.every((s) => s.reps < s.targetReps)) {
    return result('plateau', reason, deload);
  }
  return result('plateau', reason, addRep);
}

const STATUS_ORDER: Record<OverloadStatus, number> = { regressing: 0, plateau: 1, progressing: 2, insufficient: 3 };

/** One readout per exercise trained recently: main lifts first, then whatever needs attention. */
export function overloadReadouts(workouts: WorkoutSession[], today: string): OverloadReadout[] {
  const oldest = shiftDate(today, -LOOKBACK_DAYS);
  const recent = workouts
    .filter((w) => w.completed && !w.isDeload && w.date.slice(0, 10) >= oldest && w.date.slice(0, 10) <= today)
    .sort((a, b) => a.date.localeCompare(b.date));

  const byExercise = new Map<string, { name: string; history: ScoredSession[] }>();
  for (const workout of recent) {
    for (const exerciseId of new Set(workout.exercises.map((e) => e.exerciseId))) {
      const entries = workout.exercises.filter((e) => e.exerciseId === exerciseId);
      const equipment = getExerciseById(exerciseId)?.equipment;
      const session = scoreSession(workout.date.slice(0, 10), entries, equipment === 'bodyweight' || equipment === 'band');
      if (!session) continue;
      const entry = byExercise.get(exerciseId) ?? { name: entries[0].exerciseName, history: [] };
      entry.history.push(session);
      byExercise.set(exerciseId, entry);
    }
  }

  return [...byExercise]
    .map(([id, { name, history }]) => readExercise(id, name, history, today))
    .sort((a, b) => Number(b.isMainLift) - Number(a.isMainLift)
      || STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
      || a.exerciseName.localeCompare(b.exerciseName));
}

const RECOVERY_DAYS = 14;
const MIN_RECOVERY_DAYS = 3;
const LOW_SLEEP_HOURS = 7;
const LOW_PROTEIN_SHARE = 0.8;

/** What sleep and protein say about stalled lifts, from the two weeks before today. */
export function recoveryNote({ profile, activities, foodLogs, today }: {
  profile: UserProfile | undefined;
  activities: Pick<DailyActivity, 'date' | 'sleepHours'>[];
  foodLogs: Pick<FoodLogEntry, 'date' | 'calories' | 'protein'>[];
  today: string;
}): string {
  const start = shiftDate(today, -RECOVERY_DAYS);
  const average = (values: number[]) => (values.length >= MIN_RECOVERY_DAYS ? values.reduce((a, b) => a + b, 0) / values.length : null);

  // Last night's sleep is already final, so today counts. Today's food doesn't.
  const sleep = average(activities
    .filter((a) => a.date.slice(0, 10) >= start && a.date.slice(0, 10) <= today && (a.sleepHours ?? 0) > 0)
    .map((a) => a.sleepHours as number));

  const eaten = new Map<string, { calories: number; protein: number }>();
  for (const f of foodLogs) {
    const date = f.date.slice(0, 10);
    if (date < start || date >= today) continue;
    const total = eaten.get(date) ?? { calories: 0, protein: 0 };
    eaten.set(date, { calories: total.calories + f.calories, protein: total.protein + f.protein });
  }
  // Half-logged days would make protein look low when it wasn't.
  const minCalories = profile ? calculateBMR(profile) * MIN_LOGGED_SHARE_OF_BMR : Infinity;
  const protein = average([...eaten.values()].filter((d) => d.calories > 0 && d.calories >= minCalories).map((d) => d.protein));
  const proteinTarget = profile ? calculateMacroTargets(profile).protein : 0;

  const low: string[] = [];
  if (sleep !== null && sleep < LOW_SLEEP_HOURS) low.push(`sleep is averaging ${sleep.toFixed(1)} hr (aim for ${LOW_SLEEP_HOURS}+)`);
  if (protein !== null && proteinTarget > 0 && protein < proteinTarget * LOW_PROTEIN_SHARE) {
    low.push(`protein is averaging ${Math.round(protein)} g of your ${proteinTarget} g target`);
  }
  if (low.length > 0) return `Check recovery first: ${low.join(', and ')}.`;

  const unknown = [...(sleep === null ? ['sleep'] : []), ...(protein === null || proteinTarget <= 0 ? ['protein'] : [])];
  if (unknown.length > 0) return `Not enough ${unknown.join(' or ')} data to rule out recovery. Worth a check.`;
  return 'Sleep and protein look fine, so adjust the training itself.';
}
