import { prisma } from '@/lib/prisma';
import { calculateMacroTargets, calculateTDEE } from '@/lib/algorithms/macro-calculator';
import { getChallengePhase } from '@/lib/algorithms/challenge-phases';
import { computeStepTarget } from '@/lib/algorithms/step-target';
import { getWorkoutPlan } from '@/lib/data/workout-templates';
import { addDays, describeSchedule, hasProgress, planScheduleShift, scheduleChanged, type ScheduleOptions } from '@/lib/algorithms/schedule-plan';
import { getWeekNumber, parseDateOnly } from '@/lib/utils';
import { calorieFloor, isCalendarDate, planReschedule, RESCHEDULE_ERRORS } from '@fittrack/core';
import { getTrainingOffsets, getUserToday, scheduleCardioSessions, scheduleWorkouts, type CardioSessionInput } from './workout-plan-service';
import { toCalcUserProfile } from './fitness-profile-adapter';
import { addCoachMemory } from './coach-memory-service';
import type { FitnessProfile } from '@/generated/prisma/client';
import type { WorkoutSplit, ActivityLevel } from '@/types';

// Shared with src/lib/algorithms/workout-generator.ts's CoachingNotes shape.
export interface CoachingNotes {
  intensityModifier?: number;
  exerciseOverrides?: Record<string, { intensityModifier?: number; notes?: string }>;
  generalNotes?: string;
  lastUpdated?: string;
}

export function formatCoachingNotes(notes: CoachingNotes): string {
  const parts: string[] = [];
  if (notes.intensityModifier && notes.intensityModifier !== 1.0) {
    const pct = Math.round((notes.intensityModifier - 1) * 100);
    parts.push(`Overall intensity: ${pct > 0 ? '+' : ''}${pct}% on all lifts`);
  }
  if (notes.generalNotes) parts.push(notes.generalNotes);
  if (notes.exerciseOverrides) {
    for (const [exercise, override] of Object.entries(notes.exerciseOverrides)) {
      const parts2: string[] = [];
      if (override.intensityModifier && override.intensityModifier !== 1.0) {
        const pct = Math.round((override.intensityModifier - 1) * 100);
        parts2.push(`${pct > 0 ? '+' : ''}${pct}% load`);
      }
      if (override.notes) parts2.push(override.notes);
      if (parts2.length) parts.push(`${exercise}: ${parts2.join(', ')}`);
    }
  }
  return parts.join('\n- ');
}

export interface ActionResult {
  resultText: string;
  profile: FitnessProfile;
  /** False when the action ran but had nothing to change. */
  changed?: boolean;
  /** Sessions affected. Only set once a plan has been scheduled. */
  counts?: { added: number; replaced: number; kept: number; moved?: number };
}

export async function saveCoachingInstructionsAction(
  userId: string,
  profile: FitnessProfile,
  input: {
    intensityModifier?: number;
    exerciseOverrides?: Record<string, { intensityModifier?: number; notes?: string }>;
    generalNotes?: string;
  },
): Promise<ActionResult> {
  let existing: CoachingNotes = {};
  if (profile.coachingNotes) {
    try { existing = JSON.parse(profile.coachingNotes); } catch { /* ignore */ }
  }

  // Guardrail: a coach turn can nudge load, never double it or halve it.
  const clampIntensity = (value: number) => Math.min(1.3, Math.max(0.5, value));
  const exerciseOverrides = input.exerciseOverrides && Object.fromEntries(
    Object.entries(input.exerciseOverrides).map(([exercise, override]) => [exercise, {
      ...override,
      ...(override.intensityModifier !== undefined && { intensityModifier: clampIntensity(override.intensityModifier) }),
    }]),
  );
  const merged: CoachingNotes = {
    ...existing,
    ...(input.intensityModifier !== undefined && { intensityModifier: clampIntensity(input.intensityModifier) }),
    ...(input.generalNotes && { generalNotes: [existing.generalNotes, input.generalNotes].filter(Boolean).join('. ') }),
    exerciseOverrides: {
      ...existing.exerciseOverrides,
      ...exerciseOverrides,
    },
    lastUpdated: new Date().toISOString().split('T')[0],
  };

  await prisma.fitnessProfile.updateMany({
    where: { userId },
    data: { coachingNotes: JSON.stringify(merged) },
  });
  const updated = { ...profile, coachingNotes: JSON.stringify(merged) };

  await addCoachMemory(userId, {
    category: 'action',
    content: `Set training instructions: ${formatCoachingNotes(merged) || 'general update'}`,
  });

  return { resultText: 'Instructions saved successfully. These will now affect future workout generation.', profile: updated };
}

// The coach plans the rest of this week and all of next, replacing what hasn't
// been started. Only filling empty days would ignore any request to change a plan.
const COACH_SCHEDULE: ScheduleOptions = { replaceIncomplete: true, weeks: 2 };

export async function scheduleWorkoutPlanAction(
  userId: string,
  profile: FitnessProfile,
  input: { split?: WorkoutSplit; stepTarget?: number; cardioSessions?: CardioSessionInput[] },
  schedule: ScheduleOptions = COACH_SCHEDULE,
): Promise<ActionResult> {
  let current = profile;

  const profileUpdate: { preferredSplit?: WorkoutSplit; stepTarget?: number } = {};
  if (input.split && input.split !== current.preferredSplit && getWorkoutPlan(input.split)) {
    profileUpdate.preferredSplit = input.split;
  }
  if (input.stepTarget !== undefined) {
    profileUpdate.stepTarget = Math.min(20000, Math.max(3000, Math.round(input.stepTarget)));
  }
  if (Object.keys(profileUpdate).length > 0) {
    await prisma.fitnessProfile.updateMany({ where: { userId }, data: profileUpdate });
    current = { ...current, ...profileUpdate };
  }

  if (!getWorkoutPlan(current.preferredSplit)) {
    return { resultText: `Could not schedule workouts: unknown split "${current.preferredSplit}".`, profile: current };
  }

  const options = { ...schedule, today: schedule.today ?? await getUserToday(userId) };
  const lifting = await scheduleWorkouts(userId, current, options);
  const cardio = await scheduleCardioSessions(userId, input.cardioSessions ?? [], {
    ...options, onlyFreeDays: !options.replaceIncomplete,
  });

  const replacedCardio = new Set(cardio.replaced.map((s) => s.id));
  // Cardio started since the lifting pass read it, so it is reported as started.
  const startedCardio = new Map(cardio.survivors.map((s) => [s.id, s]));
  const outcome = {
    created: [...lifting.created, ...cardio.created],
    replaced: [...lifting.replaced, ...cardio.replaced],
    kept: [...lifting.kept, ...lifting.unchanged]
      .filter((s) => !replacedCardio.has(s.id))
      .map((s) => startedCardio.get(s.id) ?? s)
      .map((s) => ({ date: s.date, name: s.name, completed: s.completed, started: hasProgress(s) })),
    skipped: cardio.skipped,
  };

  const settings: string[] = [];
  if (current.preferredSplit !== profile.preferredSplit) {
    settings.push(`Training split changed from ${profile.preferredSplit} to ${current.preferredSplit}.`);
  }
  if (current.stepTarget !== profile.stepTarget) {
    settings.push(`Daily step target set to ${current.stepTarget.toLocaleString()}.`);
  } else if (input.stepTarget !== undefined) {
    settings.push(`Daily step target was already ${current.stepTarget.toLocaleString()}.`);
  }

  const settingsChanged = current.preferredSplit !== profile.preferredSplit || current.stepTarget !== profile.stepTarget;
  const changed = scheduleChanged(outcome) || settingsChanged;
  if (changed) {
    const memoryParts = [
      `${current.preferredSplit} plan: scheduled ${outcome.created.length} session(s), replaced ${outcome.replaced.length}`,
    ];
    if (cardio.created.length > 0) memoryParts.push(`${cardio.created.length} of the new ones cardio`);
    if (current.stepTarget !== profile.stepTarget) memoryParts.push(`step target set to ${current.stepTarget}/day`);
    await addCoachMemory(userId, { category: 'action', content: `${memoryParts.join('; ')}.` });
  }

  return {
    resultText: [describeSchedule(outcome), ...settings].join('\n\n'),
    profile: current,
    changed,
    counts: { added: outcome.created.length, replaced: outcome.replaced.length, kept: outcome.kept.length },
  };
}

export async function setNutritionTargetsAction(
  userId: string,
  profile: FitnessProfile,
  input: { calories: number; protein?: number; carbs?: number; fat?: number; reason: string },
): Promise<ActionResult> {
  const baseMacros = calculateMacroTargets(toCalcUserProfile(profile));
  // Guardrail: the same floor the adaptive plan uses (resting burn, with an
  // absolute minimum). A coach turn can set an aggressive target, never an
  // unsafe one — below-floor requests land on the floor and say so.
  const floor = calorieFloor(toCalcUserProfile(profile) as never);
  const requestedCalories = Math.round(input.calories);
  const calories = Math.max(requestedCalories, floor);
  const protein = input.protein ?? baseMacros.protein;
  const proteinCalories = protein * 4;
  const remaining = calories - proteinCalories;
  const fat = input.fat ?? Math.max(Math.round((remaining * 0.25) / 9), 30);
  const carbs = input.carbs ?? Math.max(Math.round((remaining - fat * 9) / 4), 50);

  let previousCalories = baseMacros.calories;
  if (profile.nutritionTargetOverride) {
    try {
      const existingOverride = JSON.parse(profile.nutritionTargetOverride) as { calories?: number };
      if (typeof existingOverride.calories === 'number') previousCalories = existingOverride.calories;
    } catch { /* ignore */ }
  }

  const resolved = { calories, protein, carbs, fat };
  const today = new Date().toISOString().split('T')[0];
  const overrideJson = JSON.stringify({ ...resolved, reason: input.reason, setAt: today });

  await prisma.fitnessProfile.updateMany({ where: { userId }, data: { nutritionTargetOverride: overrideJson } });
  const updated = { ...profile, nutritionTargetOverride: overrideJson };

  await prisma.nutritionAdjustment.create({
    data: { userId, date: today, previousCalories, newCalories: calories, reason: input.reason, weeklyWeightChange: 0 },
  });

  await addCoachMemory(userId, {
    category: 'action',
    content: `Set nutrition target: ${resolved.calories} kcal (${input.reason}), changed from ${previousCalories} kcal.`,
  });

  return {
    resultText: `Nutrition targets updated: ${resolved.calories} kcal, ${resolved.protein}g protein, ${resolved.carbs}g carbs, ${resolved.fat}g fat. These now override the auto-calculated targets everywhere in the app.` +
      (calories > requestedCalories
        ? ` Note: ${requestedCalories} kcal is below the safe minimum for this user, so the target was set to the ${floor} kcal floor instead — tell them plainly and do not suggest eating below it.`
        : ''),
    profile: updated,
  };
}

export async function setAiCoachGoalAction(
  userId: string,
  profile: FitnessProfile,
  input: { goalDescription: string },
): Promise<ActionResult> {
  await prisma.fitnessProfile.updateMany({
    where: { userId },
    data: { goal: 'ai_coach', aiCoachGoal: input.goalDescription },
  });
  const updated = { ...profile, goal: 'ai_coach', aiCoachGoal: input.goalDescription };

  await addCoachMemory(userId, {
    category: 'action',
    content: `Switched to AI Coach Mode with goal: "${input.goalDescription}"`,
  });

  return {
    resultText: `AI Coach Mode enabled with goal: "${input.goalDescription}". Now set concrete nutrition and workout targets for it with set_nutrition_targets and schedule_workout_plan.`,
    profile: updated,
  };
}

/**
 * The Transformation Challenge's equivalent of AI Coach Mode's tool-calling loop,
 * but deterministic instead of LLM-driven: called directly whenever a challenge
 * starts or advances to a new week, so the current phase's targets actually reach
 * FitnessProfile (nutritionTargetOverride, stepTarget) and real scheduled
 * WorkoutSession rows, instead of only being displayed on the /challenge page.
 */
export async function applyTransformationChallengePhaseAction(
  userId: string,
  profile: FitnessProfile,
  challenge: { currentWeek: number },
): Promise<ActionResult> {
  const phase = getChallengePhase(challenge.currentWeek);

  let current = profile;
  if (current.goal !== 'challenge') {
    await prisma.fitnessProfile.updateMany({ where: { userId }, data: { goal: 'challenge' } });
    current = { ...current, goal: 'challenge' };
  }

  const tdee = calculateTDEE(toCalcUserProfile(current));
  const targetCalories = Math.round(tdee - phase.targets.calorieDeficit);

  const nutritionResult = await setNutritionTargetsAction(userId, current, {
    calories: targetCalories,
    reason: `Transformation Challenge Phase ${phase.phase}: ${phase.label} (week ${challenge.currentWeek}/12)`,
  });
  current = nutritionResult.profile;

  const trainingOffsets = getWorkoutPlan(current.preferredSplit) ? getTrainingOffsets(current) : [1, 3, 5];
  const cardioGap = Math.max(0, phase.targets.workoutsPerWeek - trainingOffsets.length);
  const availableOffsets = [0, 1, 2, 3, 4, 5, 6].filter((offset) => !trainingOffsets.includes(offset));
  const cardioSessions: CardioSessionInput[] = availableOffsets.slice(0, cardioGap).map((offset) => ({
    dayOffset: offset,
    name: 'Transformation Cardio',
    durationMinutes: 30,
    notes: `Phase ${phase.phase} (${phase.label}) NEAT/cardio target`,
  }));

  const workoutResult = await scheduleWorkoutPlanAction(userId, current, {
    stepTarget: phase.targets.steps,
    cardioSessions,
  }, {}); // Runs by itself each week, so it only fills empty days; nobody asked for a new plan.
  current = workoutResult.profile;

  await addCoachMemory(userId, {
    category: 'action',
    content: `Transformation Challenge: entered Phase ${phase.phase} (${phase.label}, week ${challenge.currentWeek}/12) — ${targetCalories} kcal/day, ${phase.targets.steps.toLocaleString()} steps/day, workouts scheduled.`,
  });

  return {
    resultText: [
      `Transformation Challenge — Phase ${phase.phase}: ${phase.label} (week ${challenge.currentWeek}/12).`,
      nutritionResult.resultText,
      workoutResult.resultText,
    ].join('\n\n'),
    profile: current,
  };
}

/**
 * Called when a Transformation Challenge ends. Without this, FitnessProfile.goal
 * stays permanently stuck at 'challenge' with the last phase's stepTarget/
 * nutritionTargetOverride frozen in place, and the Settings UI (which hides the
 * manual split/step pickers for goal === 'challenge') would have no way back to
 * a normal goal. Reverts to 'maintain' — a neutral default — and clears the
 * override/step target so the generic formulas take over again until the user
 * picks a new goal.
 */
export async function releaseTransformationChallengeAction(
  userId: string,
  profile: FitnessProfile,
): Promise<ActionResult> {
  if (profile.goal !== 'challenge') {
    return { resultText: 'No transformation challenge targets to release.', profile };
  }

  const stepTarget = computeStepTarget(profile.activityLevel as ActivityLevel, 'maintain');
  await prisma.fitnessProfile.updateMany({
    where: { userId },
    data: { goal: 'maintain', nutritionTargetOverride: null, stepTarget },
  });
  const updated = { ...profile, goal: 'maintain', nutritionTargetOverride: null, stepTarget };

  await addCoachMemory(userId, {
    category: 'action',
    content: 'Transformation Challenge ended — goal reverted to "maintain" and nutrition/step targets reset to the standard formula.',
  });

  return { resultText: 'Transformation Challenge ended. Goal reset to maintain.', profile: updated };
}

export interface AdjustScheduleInput {
  /** Move every upcoming unstarted workout out by this many days (flu, travel). */
  shiftDays?: number;
  /** No workouts before this date (YYYY-MM-DD); the plan shifts to start then. */
  pauseUntil?: string;
  /** Move one workout: the session on this date (YYYY-MM-DD)… */
  moveFromDate?: string;
  /** …to this date (YYYY-MM-DD). Same move/swap/stack rules as the Train tab. */
  moveToDate?: string;
  /** Which session, when more than one sits on moveFromDate. */
  sessionName?: string;
  reason?: string;
}

const weekdayName = (date: string) =>
  ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.parse(date.slice(0, 10))).getUTCDay()];
const sessionLine = (date: string, name: string) => `- ${weekdayName(date)} ${date.slice(0, 10)}: ${name}`;

/**
 * Changing when already-scheduled workouts happen, as opposed to generating a
 * new plan: shift/pause the whole upcoming plan (illness, travel) or move one
 * session. Completed, started and past sessions never move, and every write
 * re-checks that inside the transaction, so a workout started while the coach
 * was replying is left exactly where it is and reported as kept.
 */
export async function adjustWorkoutScheduleAction(
  userId: string,
  profile: FitnessProfile,
  input: AdjustScheduleInput,
): Promise<ActionResult> {
  const today = await getUserToday(userId);
  // Far enough to cover a shifted plan and any session a move could swap with.
  const horizon = addDays(today, 49);
  const existing = await prisma.workoutSession.findMany({
    where: { userId, date: { gte: today, lt: addDays(horizon, 1) } },
    orderBy: { date: 'asc' },
  });

  // One session to another day, by the Train tab's rules.
  if (input.moveFromDate !== undefined || input.moveToDate !== undefined) {
    if (!isCalendarDate(input.moveFromDate) || !isCalendarDate(input.moveToDate)) {
      return { resultText: 'Nothing was moved: I need both the workout\'s current date and the new date (YYYY-MM-DD).', profile, changed: false };
    }
    const onDay = existing.filter((s) => s.date.slice(0, 10) === input.moveFromDate);
    const wanted = input.sessionName?.trim().toLowerCase();
    const session = (wanted && onDay.find((s) => s.name.trim().toLowerCase() === wanted))
      || onDay.find((s) => !hasProgress(s))
      || onDay[0];
    if (!session) {
      return { resultText: `Nothing was moved: there is no workout scheduled on ${input.moveFromDate}.`, profile, changed: false };
    }
    if (hasProgress(session) && !session.completed) {
      return { resultText: `Nothing was moved: ${session.name} on ${input.moveFromDate} has already been started, so it stays where it is.`, profile, changed: false };
    }
    const plan = planReschedule({ sessions: existing, sessionId: session.sessionId, to: input.moveToDate, today });
    if (!plan.ok) {
      return { resultText: `Nothing was moved: ${RESCHEDULE_ERRORS[plan.reason]}`, profile, changed: false };
    }
    if (plan.mode === 'unchanged') {
      return { resultText: `${session.name} is already on ${input.moveToDate}, so nothing needed moving.`, profile, changed: false };
    }
    const bySessionId = new Map(existing.map((s) => [s.sessionId, s]));
    const applied = await applyDateMoves(userId, plan.moves.map((m) => ({
      id: bySessionId.get(m.sessionId)!.id, from: m.from, to: m.to,
    })));
    if (applied.length === 0) {
      return { resultText: 'Nothing was moved: that workout just changed (started, finished or moved). It stays where it is.', profile, changed: false };
    }
    const lines = plan.moves
      .filter((m) => applied.some((a) => a.id === bySessionId.get(m.sessionId)!.id))
      .map((m) => `- ${bySessionId.get(m.sessionId)!.name}: ${weekdayName(m.from)} ${m.from.slice(0, 10)} → ${weekdayName(m.to)} ${m.to}`);
    const modeNote = plan.mode === 'swap'
      ? 'The two days swapped workouts, so both days still have one session each.'
      : plan.mode === 'stack'
        ? 'That day already had a workout, so both now sit on it.'
        : '';
    await addCoachMemory(userId, {
      category: 'action',
      content: `Moved ${session.name} from ${input.moveFromDate} to ${input.moveToDate}${input.reason ? ` (${input.reason})` : ''}.`,
    });
    return {
      resultText: [`Moved (${lines.length}):\n${lines.join('\n')}`, modeNote].filter(Boolean).join('\n\n'),
      profile, changed: true,
      counts: { added: 0, replaced: 0, kept: 0, moved: lines.length },
    };
  }

  // Shift or pause the whole upcoming plan.
  const plan = planScheduleShift({ today, existing, shiftDays: input.shiftDays, pauseUntil: input.pauseUntil });
  if (plan.moves.length === 0) {
    return { resultText: plan.reason ?? 'Nothing was moved.', profile, changed: false };
  }
  const applied = await applyDateMoves(userId, plan.moves.map((m) => ({ id: m.session.id, from: m.from, to: m.to })));
  const appliedIds = new Set(applied.map((a) => a.id));
  const moved = plan.moves.filter((m) => appliedIds.has(m.session.id));
  const skipped = plan.moves.filter((m) => !appliedIds.has(m.session.id));
  if (moved.length === 0) {
    return { resultText: 'Nothing was moved: those workouts just changed (started, finished or moved). They stay where they are.', profile, changed: false };
  }
  const lines = moved.map((m) => `- ${m.session.name}: ${weekdayName(m.from)} ${m.from.slice(0, 10)} → ${weekdayName(m.to)} ${m.to}`);
  const keptLines = [
    ...plan.kept.map((s) => sessionLine(s.date, `${s.name} (${s.completed ? 'already completed' : 'already started'}, left as is)`)),
    ...skipped.map((m) => sessionLine(m.from, `${m.session.name} (just changed, left as is)`)),
  ];
  await addCoachMemory(userId, {
    category: 'action',
    content: `Shifted ${moved.length} upcoming workout(s) out by ${plan.deltaDays} day(s)${input.reason ? ` (${input.reason})` : ''}; next session ${moved[0].to}.`,
  });
  return {
    resultText: [
      `Moved ${moved.length} workout(s) out by ${plan.deltaDays} day(s). Nothing is scheduled before ${moved[0].to}:\n${lines.join('\n')}`,
      ...(keptLines.length ? [`Kept, not moved (${keptLines.length}):\n${keptLines.join('\n')}`] : []),
    ].join('\n\n'),
    profile, changed: true,
    counts: { added: 0, replaced: 0, kept: keptLines.length, moved: moved.length },
  };
}

/**
 * Date updates only, guarded: a session that was started, finished or moved
 * since it was read no longer matches and is skipped, never overwritten.
 * Returns the moves that actually landed.
 */
async function applyDateMoves(
  userId: string,
  moves: Array<{ id: string; from: string; to: string }>,
): Promise<Array<{ id: string; from: string; to: string }>> {
  return prisma.$transaction(async (tx) => {
    const current = await tx.workoutSession.findMany({ where: { userId, id: { in: moves.map((m) => m.id) } } });
    const byId = new Map(current.map((s) => [s.id, s]));
    const applied: typeof moves = [];
    for (const move of moves) {
      const row = byId.get(move.id);
      if (!row || row.date !== move.from || hasProgress(row)) continue;
      await tx.workoutSession.update({
        where: { id: move.id },
        data: { date: move.to, weekNumber: getWeekNumber(parseDateOnly(move.to)) },
      });
      applied.push(move);
    }
    return applied;
  }, { timeout: 15_000 });
}

export async function rememberInsightAction(
  userId: string,
  input: { category: 'insight' | 'preference' | 'constraint' | 'outcome'; content: string },
): Promise<{ resultText: string }> {
  await addCoachMemory(userId, {
    category: input.category,
    content: input.content,
    pinned: input.category === 'constraint',
  });
  return { resultText: 'Noted — this will inform coaching in future sessions too.' };
}
