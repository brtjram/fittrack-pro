import type {
  Equipment, EquipmentAccess, UserProfile, WorkoutSession, WorkoutExercise, WorkoutSet, WorkoutTemplate,
} from '@/types';
import { getWorkoutPlan, getNextWorkoutTemplate } from '@/lib/data/workout-templates';
import { exercises as exerciseCatalog, getExerciseById } from '@/lib/data/exercises';
import { DELOAD_EVERY_N_WEEKS, applyDeload, calculateProgression } from './progressive-overload';
import { generateId, getWeekNumber, parseDateOnly, toDateString } from '@/lib/utils';

export interface CoachingNotes {
  intensityModifier?: number;
  exerciseOverrides?: Record<string, { intensityModifier?: number; notes?: string }>;
  generalNotes?: string;
  lastUpdated?: string;
}

// ------------------------------------------------------------- equipment
//
// Onboarding asks what the user can train with; the templates are written
// for a full gym. Anything the user's equipment can't do is swapped for the
// closest movement they can do, in preference order. 'minimal' ("bands and
// whatever is around") gets the bodyweight plan — there are no band
// movements in the catalog to prescribe honestly. Unknown/missing equipment
// (profiles from before the question existed) keeps the full-gym plan.

const ALLOWED_EQUIPMENT: Record<string, Equipment[]> = {
  dumbbells: ['dumbbell', 'bodyweight'],
  bodyweight: ['bodyweight'],
  minimal: ['bodyweight'],
};

export function allowedEquipmentFor(access: EquipmentAccess | null | undefined): Equipment[] | null {
  return (access && ALLOWED_EQUIPMENT[access]) || null; // null = everything (full gym)
}

/** Substitute chains: template exercise -> replacements, best first. */
const SUBSTITUTES: Record<string, { dumbbells: string[]; bodyweight: string[] }> = {
  'bench-press': { dumbbells: ['db-bench-press'], bodyweight: ['push-up', 'wide-push-up', 'decline-push-up'] },
  'incline-bench': { dumbbells: ['incline-db-press'], bodyweight: ['decline-push-up', 'push-up'] },
  'db-bench-press': { dumbbells: ['db-bench-press'], bodyweight: ['push-up', 'wide-push-up', 'incline-push-up'] },
  'incline-db-press': { dumbbells: ['incline-db-press'], bodyweight: ['incline-push-up', 'decline-push-up', 'push-up'] },
  'db-fly': { dumbbells: ['db-fly'], bodyweight: ['wide-push-up', 'archer-push-up', 'incline-push-up'] },
  'cable-crossover': { dumbbells: ['db-fly', 'push-up'], bodyweight: ['archer-push-up', 'wide-push-up', 'incline-push-up', 'decline-push-up'] },
  'machine-chest-press': { dumbbells: ['db-fly', 'db-bench-press'], bodyweight: ['push-up', 'diamond-push-up', 'wide-push-up'] },
  'pec-deck': { dumbbells: ['db-fly'], bodyweight: ['wide-push-up', 'archer-push-up'] },
  'ohp': { dumbbells: ['db-shoulder-press'], bodyweight: ['pike-push-up', 'wall-slide'] },
  'db-shoulder-press': { dumbbells: ['db-shoulder-press'], bodyweight: ['pike-push-up', 'wall-slide'] },
  'arnold-press': { dumbbells: ['arnold-press'], bodyweight: ['pike-push-up', 'wall-slide', 'shoulder-tap'] },
  'machine-shoulder-press': { dumbbells: ['db-shoulder-press'], bodyweight: ['pike-push-up', 'wall-slide'] },
  'lateral-raise': { dumbbells: ['lateral-raise'], bodyweight: ['prone-y-raise', 'shoulder-tap', 'wall-slide'] },
  'cable-lateral-raise': { dumbbells: ['lateral-raise'], bodyweight: ['prone-y-raise', 'shoulder-tap'] },
  'front-raise': { dumbbells: ['front-raise'], bodyweight: ['prone-y-raise', 'wall-slide'] },
  'reverse-fly': { dumbbells: ['reverse-fly'], bodyweight: ['prone-reverse-fly', 'prone-y-raise'] },
  'face-pull': { dumbbells: ['reverse-fly', 'db-row'], bodyweight: ['prone-reverse-fly', 'prone-y-raise'] },
  'upright-row': { dumbbells: ['db-upright-row', 'lateral-raise'], bodyweight: ['prone-y-raise', 'shoulder-tap', 'wall-slide'] },
  'barbell-row': { dumbbells: ['db-row', 'chest-supported-row'], bodyweight: ['inverted-row', 'towel-row'] },
  't-bar-row': { dumbbells: ['chest-supported-row', 'db-row'], bodyweight: ['inverted-row', 'towel-row'] },
  'cable-row': { dumbbells: ['db-row', 'chest-supported-row'], bodyweight: ['towel-row', 'inverted-row'] },
  'machine-row': { dumbbells: ['chest-supported-row', 'db-row'], bodyweight: ['inverted-row', 'towel-row'] },
  'lat-pulldown': { dumbbells: ['db-pullover', 'db-row'], bodyweight: ['pull-up', 'inverted-row'] },
  'straight-arm-pulldown': { dumbbells: ['db-pullover', 'chest-supported-row'], bodyweight: ['towel-row', 'superman', 'inverted-row'] },
  'deadlift': { dumbbells: ['db-deadlift', 'db-rdl'], bodyweight: ['single-leg-rdl', 'glute-bridge', 'nordic-curl'] },
  'barbell-curl': { dumbbells: ['db-curl', 'incline-curl'], bodyweight: ['towel-curl', 'doorway-curl', 'underhand-inverted-row'] },
  'cable-curl': { dumbbells: ['db-curl', 'incline-curl', 'hammer-curl'], bodyweight: ['towel-curl', 'doorway-curl', 'underhand-inverted-row'] },
  'preacher-curl': { dumbbells: ['concentration-curl', 'incline-curl'], bodyweight: ['doorway-curl', 'towel-curl'] },
  'hammer-curl': { dumbbells: ['hammer-curl'], bodyweight: ['underhand-inverted-row', 'towel-curl', 'doorway-curl'] },
  'incline-curl': { dumbbells: ['incline-curl'], bodyweight: ['towel-curl', 'doorway-curl'] },
  'tricep-pushdown': { dumbbells: ['db-kickback', 'overhead-extension'], bodyweight: ['diamond-push-up', 'bench-dip', 'tricep-dip'] },
  'rope-pushdown': { dumbbells: ['db-kickback', 'overhead-extension'], bodyweight: ['tricep-dip', 'bench-dip', 'diamond-push-up'] },
  'cable-kickback': { dumbbells: ['db-kickback'], bodyweight: ['bench-dip', 'diamond-push-up'] },
  'close-grip-bench': { dumbbells: ['diamond-push-up', 'db-bench-press'], bodyweight: ['diamond-push-up', 'push-up'] },
  'skull-crusher': { dumbbells: ['overhead-extension', 'db-kickback'], bodyweight: ['diamond-push-up', 'bench-dip', 'tricep-dip'] },
  'overhead-extension': { dumbbells: ['overhead-extension'], bodyweight: ['diamond-push-up', 'bench-dip'] },
  'squat': { dumbbells: ['goblet-squat', 'bulgarian-split'], bodyweight: ['bodyweight-squat', 'split-squat', 'reverse-lunge'] },
  'front-squat': { dumbbells: ['goblet-squat', 'bulgarian-split'], bodyweight: ['split-squat', 'bodyweight-squat', 'reverse-lunge'] },
  'hack-squat': { dumbbells: ['goblet-squat', 'step-up'], bodyweight: ['split-squat', 'bodyweight-squat'] },
  'leg-press': { dumbbells: ['bulgarian-split', 'lunge', 'step-up'], bodyweight: ['split-squat', 'reverse-lunge', 'bodyweight-squat'] },
  'leg-extension': { dumbbells: ['step-up', 'lunge', 'goblet-squat'], bodyweight: ['reverse-lunge', 'split-squat', 'bodyweight-squat'] },
  'bulgarian-split': { dumbbells: ['bulgarian-split'], bodyweight: ['split-squat', 'reverse-lunge'] },
  'rdl': { dumbbells: ['db-rdl', 'db-deadlift'], bodyweight: ['single-leg-rdl', 'glute-bridge', 'nordic-curl'] },
  'db-rdl': { dumbbells: ['db-rdl'], bodyweight: ['single-leg-rdl', 'glute-bridge'] },
  'leg-curl': { dumbbells: ['nordic-curl', 'db-rdl'], bodyweight: ['nordic-curl', 'single-leg-rdl'] },
  'seated-leg-curl': { dumbbells: ['nordic-curl', 'db-rdl'], bodyweight: ['nordic-curl', 'glute-bridge'] },
  'good-morning': { dumbbells: ['db-rdl'], bodyweight: ['single-leg-rdl', 'superman'] },
  'hip-thrust': { dumbbells: ['db-hip-thrust', 'glute-bridge'], bodyweight: ['glute-bridge', 'single-leg-rdl'] },
  'cable-pull-through': { dumbbells: ['db-hip-thrust', 'db-rdl'], bodyweight: ['glute-bridge', 'single-leg-rdl'] },
  'cable-kickback-glute': { dumbbells: ['glute-bridge', 'step-up'], bodyweight: ['glute-bridge', 'reverse-lunge'] },
  'standing-calf-raise': { dumbbells: ['db-calf-raise', 'bw-calf-raise'], bodyweight: ['bw-calf-raise'] },
  'seated-calf-raise': { dumbbells: ['db-calf-raise', 'bw-calf-raise'], bodyweight: ['bw-calf-raise'] },
  'cable-crunch': { dumbbells: ['crunch', 'russian-twist'], bodyweight: ['crunch', 'russian-twist'] },
};

/**
 * The exercise ids a template becomes for this equipment access, in template
 * order. Movements the user can already do keep their slot (and are reserved
 * first, so a substitute never duplicates one); the rest take the first
 * substitute that is allowed and not already in the session. A chain that
 * runs dry falls back to any allowed movement for the same muscle group —
 * and if even that fails the slot is dropped rather than prescribing
 * equipment the user does not have.
 */
export function resolveExerciseIds(
  template: WorkoutTemplate,
  access: EquipmentAccess | null | undefined,
): string[] {
  return resolveTemplateSlots(template, access).map((slot) => slot.exerciseId);
}

function resolveTemplateSlots(
  template: WorkoutTemplate,
  access: EquipmentAccess | null | undefined,
): Array<{ slotIndex: number; exerciseId: string }> {
  const allowed = allowedEquipmentFor(access);
  if (!allowed) {
    return template.exercises.map((e, slotIndex) => ({ slotIndex, exerciseId: e.exerciseId }));
  }
  const level = access === 'dumbbells' ? 'dumbbells' : 'bodyweight';
  const canDo = (id: string) => {
    const info = getExerciseById(id);
    return !!info && allowed.includes(info.equipment);
  };

  const used = new Set(template.exercises.map((e) => e.exerciseId).filter(canDo));
  const slots: Array<{ slotIndex: number; exerciseId: string }> = [];
  template.exercises.forEach(({ exerciseId }, slotIndex) => {
    if (canDo(exerciseId)) {
      slots.push({ slotIndex, exerciseId });
      return;
    }
    const chain = SUBSTITUTES[exerciseId]?.[level] ?? [];
    let pick = chain.find((id) => canDo(id) && !used.has(id));
    if (!pick) {
      const muscle = getExerciseById(exerciseId)?.muscleGroup;
      pick = exerciseCatalog.find(
        (e) => e.muscleGroup === muscle && allowed.includes(e.equipment) && !used.has(e.id),
      )?.id;
    }
    if (!pick) return; // Dropped rather than prescribing equipment they lack.
    used.add(pick);
    slots.push({ slotIndex, exerciseId: pick });
  });
  return slots;
}

// ---------------------------------------------------------------- deload
//
// A lighter week every fourth *training* week — counted from training
// actually done, not the calendar. Three completed hard weeks since the
// last lighter week make the next training week lighter; a missed week
// (flu, travel, life) adds nothing, so the lighter week slides with the
// plan instead of landing on a fixed calendar week. A long layoff (3+
// empty weeks) is recovery already, so the count starts over rather than
// greeting the return week with a deload. With fewer than 3 completed
// sessions there is nothing to deload from, so a new user's first week is
// a normal week. When it does apply it is labelled in plain language.

export const DELOAD_MIN_COMPLETED_SESSIONS = 3;
export const LIGHTER_WEEK_NOTE =
  'Lighter week: easier weights and fewer sets on purpose, so your body can recover and come back stronger next week.';

/** Hard training weeks between lighter weeks (every 4th training week). */
export const HARD_WEEKS_BEFORE_LIGHTER = DELOAD_EVERY_N_WEEKS - 1;
/** Empty weeks allowed inside a block before the cadence resets. */
const DELOAD_MAX_EMPTY_WEEKS = 2;

export interface DeloadHistorySession {
  date?: string;
  completed: boolean;
  isDeload?: boolean;
  splitDay?: string;
}

const DAY_MS = 86_400_000;
/** Sunday (YYYY-MM-DD) starting the Sun–Sat week containing `date`. */
function weekStartOf(date: string): string {
  const ms = Date.parse(date.slice(0, 10));
  return new Date(ms - new Date(ms).getUTCDay() * DAY_MS).toISOString().slice(0, 10);
}
const weeksBetween = (fromWeek: string, toWeek: string) =>
  Math.round((Date.parse(toWeek) - Date.parse(fromWeek)) / (7 * DAY_MS));

/**
 * Is the week containing `targetDate` a lighter week, given the training
 * actually completed before it? `history` is completed sessions; callers
 * projecting a multi-week plan may also pass already-planned sessions
 * marked completed, so a lighter week is projected into the plan and then
 * moves with it if the plan shifts. Planned-but-missed sessions must NOT
 * be passed as completed — that is what makes a missed week slide the
 * lighter week instead of consuming it.
 */
export function isLighterWeekForDate(
  targetDate: string,
  history: DeloadHistorySession[],
  completedSessionCount?: number,
): boolean {
  const completed = history.filter((s) => s.completed && s.date);
  // Projected planned sessions in `history` count toward the gate too, so a
  // multi-week plan can project its lighter week; the distinct-week count
  // below still keeps a new user's first weeks normal.
  if (Math.max(completedSessionCount ?? 0, completed.length) < DELOAD_MIN_COMPLETED_SESSIONS) return false;
  const targetWeek = weekStartOf(targetDate);
  // Lifting only: cardio doesn't drive the strength deload cadence.
  const lifting = completed.filter((s) => s.splitDay !== 'cardio');
  // Never switch mid-week: if this week already has completed lifting,
  // the rest of the week matches it.
  const thisWeek = lifting.filter((s) => weekStartOf(s.date!) === targetWeek);
  if (thisWeek.length > 0) return thisWeek.some((s) => s.isDeload);

  const byWeek = new Map<string, boolean>(); // week start -> was a lighter week
  for (const s of lifting) {
    const week = weekStartOf(s.date!);
    if (week >= targetWeek) continue;
    byWeek.set(week, (byWeek.get(week) ?? false) || !!s.isDeload);
  }
  let hardWeeks = 0;
  let prevWeek: string | null = null;
  for (const [week, wasLighter] of [...byWeek.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (prevWeek && weeksBetween(prevWeek, week) > DELOAD_MAX_EMPTY_WEEKS + 1) hardWeeks = 0;
    hardWeeks = wasLighter ? 0 : hardWeeks + 1;
    prevWeek = week;
  }
  if (!prevWeek) return false;
  // Back after a long layoff: that was the recovery, start a fresh block.
  if (weeksBetween(prevWeek, targetWeek) > DELOAD_MAX_EMPTY_WEEKS + 1) return false;
  return hardWeeks >= HARD_WEEKS_BEFORE_LIGHTER;
}

function applyCoachingModifier(weight: number, exerciseId: string, exerciseName: string, notes: CoachingNotes): number {
  let modifier = notes.intensityModifier ?? 1.0;
  const overrides = notes.exerciseOverrides ?? {};
  const matchKey = Object.keys(overrides).find(
    (k) => k.toLowerCase() === exerciseId.toLowerCase() || k.toLowerCase() === exerciseName.toLowerCase()
  );
  if (matchKey && overrides[matchKey].intensityModifier !== undefined) {
    modifier = overrides[matchKey].intensityModifier!;
  }
  if (modifier === 1.0) return weight;
  return Math.round((weight * modifier) / 5) * 5;
}

function buildExercises(
  template: WorkoutTemplate,
  profile: UserProfile,
  recentSessions: WorkoutSession[],
  isDeload: boolean,
  coachingNotes?: CoachingNotes,
  lastSameSplitRating?: number,
): WorkoutExercise[] {
  const resolved = resolveTemplateSlots(template, profile.equipment);
  const bySlot = new Map(resolved.map((slot) => [slot.slotIndex, slot.exerciseId]));
  return resolved.map(({ slotIndex, exerciseId }) => {
    const templateExercise = template.exercises[slotIndex];
    const exerciseInfo = getExerciseById(exerciseId);
    const exerciseType = exerciseInfo?.type ?? 'compound';

    // Find last weight used for this exercise
    let lastWeight = getLastWeight(exerciseId, recentSessions);

    // If no history, estimate starting weight based on experience
    if (lastWeight === 0) {
      lastWeight = estimateStartingWeight(exerciseId, profile.experienceLevel, profile.gender);
    }

    // Calculate progression (pass rating so algorithm can adjust intensity)
    const progression = calculateProgression(
      exerciseId,
      exerciseType,
      lastWeight,
      templateExercise.reps,
      recentSessions,
      lastSameSplitRating,
    );

    let targetWeight = progression.newWeight;
    let sets = templateExercise.sets;
    let reps = templateExercise.reps;

    // Apply deload if needed
    if (isDeload) {
      const deloaded = applyDeload(targetWeight, sets);
      targetWeight = deloaded.weight;
      sets = deloaded.sets;
    }

    // Apply coaching intensity overrides
    if (coachingNotes) {
      const exerciseName = exerciseInfo?.name ?? exerciseId;
      targetWeight = applyCoachingModifier(targetWeight, exerciseId, exerciseName, coachingNotes);
    }

    // Bodyweight movements carry no load, whatever progression says.
    if (exerciseInfo?.equipment === 'bodyweight') targetWeight = 0;

    // Adjust for fat loss goal: slightly higher reps, shorter rest
    let restSeconds = templateExercise.restSeconds;
    if (profile.goal === 'fat_loss') {
      reps = Math.min(reps + 2, 15);
      restSeconds = Math.max(restSeconds - 15, 45);
    }

    const workoutSets: WorkoutSet[] = Array.from({ length: sets }, (_, j) => ({
      setNumber: j + 1,
      targetReps: reps,
      targetWeight: targetWeight,
      completed: false,
    }));

    // Superset pointers follow the substitution.
    const supersetIndex = templateExercise.supersetWith
      ? template.exercises.findIndex((e) => e.exerciseId === templateExercise.supersetWith)
      : -1;
    return {
      exerciseId,
      exerciseName: exerciseInfo?.name ?? exerciseId,
      sets: workoutSets,
      restSeconds,
      isSuperset: templateExercise.isSuperset,
      supersetWith: supersetIndex >= 0 ? bySlot.get(supersetIndex) : templateExercise.supersetWith,
    };
  });
}

export function generateNextWorkout(
  profile: UserProfile,
  recentSessions: WorkoutSession[],
  coachingNotes?: CoachingNotes,
  date?: string, // The day it's for, which decides the week number and deload. Defaults to today.
  options?: {
    /**
     * Real completed sessions, for the lighter-week gate. Callers that chain
     * generated sessions into recentSessions (marked completed so the split
     * rotation advances) must pass this, or a first week would count its own
     * planned sessions as history.
     */
    completedSessionCount?: number;
    /**
     * History the lighter-week cadence counts: completed training weeks,
     * plus any already-planned weeks being projected (marked completed).
     * Defaults to recentSessions.
     */
    deloadHistory?: DeloadHistorySession[];
  },
): WorkoutSession {
  const plan = getWorkoutPlan(profile.preferredSplit);
  if (!plan) {
    throw new Error(`Unknown split: ${profile.preferredSplit}`);
  }

  // Determine which template to use next
  const lastSession = recentSessions.find(s => s.completed);
  const template = getNextWorkoutTemplate(profile.preferredSplit, lastSession?.splitDay);
  if (!template) {
    throw new Error('No workout template available');
  }

  const today = date ? parseDateOnly(date) : new Date();
  const weekNumber = getWeekNumber(today);
  const completedCount = options?.completedSessionCount
    ?? recentSessions.filter((s) => s.completed).length;
  const isDeload = isLighterWeekForDate(toDateString(today), options?.deloadHistory ?? recentSessions, completedCount);

  // Find the rating from the last completed session with the same split day
  const lastSameSplitRating = recentSessions
    .find(s => s.completed && s.splitDay === template.splitDay)
    ?.rating;

  const exercises = buildExercises(template, profile, recentSessions, isDeload, coachingNotes, lastSameSplitRating);

  return {
    sessionId: generateId(),
    date: toDateString(today),
    name: isDeload ? `${template.name} (lighter week)` : template.name,
    splitDay: template.splitDay,
    exercises,
    completed: false,
    weekNumber,
    isDeload,
    ...(isDeload && { notes: LIGHTER_WEEK_NOTE }),
  };
}

function getLastWeight(exerciseId: string, sessions: WorkoutSession[]): number {
  for (const session of sessions) {
    const exercise = session.exercises.find(e => e.exerciseId === exerciseId);
    if (exercise && exercise.sets.length > 0) {
      const completedSets = exercise.sets.filter(s => s.completed && s.actualWeight);
      if (completedSets.length > 0) {
        return completedSets[0].actualWeight!;
      }
      return exercise.sets[0].targetWeight;
    }
  }
  return 0;
}

function estimateStartingWeight(exerciseId: string, experience: string, gender: string): number {
  // Base weights for a beginner male (in lbs)
  const baseWeights: Record<string, number> = {
    'bench-press': 95, 'incline-bench': 75, 'db-bench-press': 30, 'incline-db-press': 25,
    'ohp': 55, 'db-shoulder-press': 20, 'arnold-press': 15,
    'squat': 95, 'front-squat': 65, 'goblet-squat': 25,
    'deadlift': 115, 'rdl': 85, 'db-rdl': 30,
    'barbell-row': 75, 'db-row': 30, 'pull-up': 0,
    'barbell-curl': 35, 'db-curl': 15, 'hammer-curl': 15,
    'tricep-pushdown': 30, 'overhead-extension': 20, 'skull-crusher': 35,
    'leg-press': 135, 'leg-curl': 45, 'leg-extension': 45,
    'hip-thrust': 95, 'standing-calf-raise': 65, 'seated-calf-raise': 45,
    'lateral-raise': 10, 'front-raise': 10, 'reverse-fly': 10, 'face-pull': 20,
    'cable-crossover': 20, 'cable-curl': 20, 'cable-row': 55, 'lat-pulldown': 65,
    'close-grip-bench': 65, 'rope-pushdown': 25, 'cable-kickback': 10,
    'pec-deck': 45, 'machine-chest-press': 55, 'machine-shoulder-press': 45,
    'machine-row': 55, 'straight-arm-pulldown': 30,
    'bulgarian-split': 20, 'lunge': 20, 'hack-squat': 90,
    'cable-pull-through': 30, 'cable-kickback-glute': 15, 'step-up': 15,
    'seated-leg-curl': 45, 'good-morning': 45, 'incline-curl': 12,
    'preacher-curl': 25, 'concentration-curl': 12, 'cable-lateral-raise': 10,
    'upright-row': 45, 't-bar-row': 55,
    'db-pullover': 25, 'chest-supported-row': 25, 'db-deadlift': 35,
    'db-hip-thrust': 35, 'db-kickback': 10, 'db-upright-row': 15,
    'db-calf-raise': 25, 'db-fly': 15,
  };

  let weight = baseWeights[exerciseId] ?? 20;

  // Adjust for experience
  if (experience === 'intermediate') weight *= 1.5;
  if (experience === 'advanced') weight *= 2;

  // Adjust for gender
  if (gender === 'female') weight *= 0.6;

  return Math.round(weight / 5) * 5; // Round to nearest 5 lbs
}

export function generateWeekPlan(
  profile: UserProfile,
  recentSessions: WorkoutSession[],
): WorkoutSession[] {
  const plan = getWorkoutPlan(profile.preferredSplit);
  if (!plan) {
    throw new Error(`Unknown split: ${profile.preferredSplit}`);
  }

  const today = new Date();
  const dayOfWeek = today.getDay(); // 0=Sun
  // Week runs Sun–Sat; training days below are still Mon–Sat (offset 0 = the
  // upcoming Monday from this week's Sunday), so this schedules the current
  // week's remaining days rather than always jumping to next week.
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - dayOfWeek);

  const weekNumber = getWeekNumber(weekStart);
  const isDeload = isLighterWeekForDate(toDateString(weekStart), recentSessions);
  const sessions: WorkoutSession[] = [];

  // Use all templates in the plan for the week
  let accumulated = [...recentSessions];
  for (let i = 0; i < plan.templates.length; i++) {
    const template = plan.templates[i];
    const sessionDate = new Date(weekStart);
    // Spread workouts across the week with rest days. Offsets are from
    // Monday (+1 from the Sunday week start) — Sunday itself stays a rest day.
    const dayOffsets3 = [1, 3, 5];
    const dayOffsets4 = [1, 2, 4, 5];
    if (plan.daysPerWeek <= 3) {
      sessionDate.setDate(weekStart.getDate() + (dayOffsets3[i] !== undefined ? dayOffsets3[i] : 1 + i * 2));
    } else if (plan.daysPerWeek <= 4) {
      sessionDate.setDate(weekStart.getDate() + (dayOffsets4[i] !== undefined ? dayOffsets4[i] : 1 + i));
    } else {
      sessionDate.setDate(weekStart.getDate() + 1 + i);
    }

    const exercises = buildExercises(template, profile, accumulated, isDeload);

    const session: WorkoutSession = {
      sessionId: generateId(),
      date: toDateString(sessionDate),
      name: isDeload ? `${template.name} (lighter week)` : template.name,
      splitDay: template.splitDay,
      exercises,
      completed: false,
      weekNumber,
      isDeload,
      ...(isDeload && { notes: LIGHTER_WEEK_NOTE }),
    };
    sessions.push(session);
    accumulated = [session, ...accumulated];
  }

  return sessions;
}

export function getWorkoutSplitDescription(split: string): string {
  const descriptions: Record<string, string> = {
    ppl: 'Push/Pull/Legs - 6 days/week. High volume, great for intermediate+.',
    upper_lower: 'Upper/Lower - 4 days/week. Balanced frequency, good for all levels.',
    full_body: 'Full Body - 3 days/week. Efficient, great for beginners.',
    bro_split: 'Body Part Split - 5 days/week. Each muscle group once per week.',
  };
  return descriptions[split] ?? '';
}
