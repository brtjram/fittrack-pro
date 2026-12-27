// Per-user coach context: the facts the coach must not contradict — what
// equipment the user actually has, which days they train, and what they are
// training for. Pure so evals can pin the wording; the chat route puts the
// result in the uncached system block (never the cached static prefix).

import { isMarathonGoal, parseTrainingDays } from './schedule-plan';

export interface CoachContextProfile {
  name: string;
  age: number;
  gender: string;
  currentWeightLbs: number;
  goal: string;
  experienceLevel: string;
  preferredSplit: string;
  equipment?: string | null;
  trainingDays?: string | null;
  aiCoachGoal?: string | null;
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const EQUIPMENT_LABELS: Record<string, string> = {
  full_gym: 'full gym (barbells, cables and machines available)',
  dumbbells: 'dumbbells only — no barbell, cables or machines. Never prescribe exercises that need them; their scheduled workouts already use dumbbell and bodyweight movements',
  bodyweight: 'bodyweight only — no equipment. Never prescribe exercises that need weights, cables or machines; their scheduled workouts already use bodyweight movements',
  minimal: 'minimal equipment (bands and whatever is around) — treat as bodyweight. Never prescribe exercises that need weights, cables or machines',
};

export function buildCoachProfileContext(profile: CoachContextProfile): string {
  const equipment = profile.equipment
    ? `, equipment: ${EQUIPMENT_LABELS[profile.equipment] ?? profile.equipment}`
    : '';
  let context =
    `User profile: ${profile.name}, ${profile.age}yo ${profile.gender}, ${profile.currentWeightLbs}lbs, ` +
    `goal: ${profile.goal}, experience: ${profile.experienceLevel}, split: ${profile.preferredSplit}${equipment}.`;

  const offsets = parseTrainingDays(profile.trainingDays);
  if (offsets.length > 0) {
    const days = offsets.map((offset) => DAY_NAMES[offset]).join(', ');
    context +=
      `\n\nTraining days: ${offsets.length} day${offsets.length === 1 ? '' : 's'} a week (${days}). ` +
      'Their scheduled workouts land exactly on those days — do not add extra training days or move sessions to other days unless they ask.';
  }

  if (profile.goal === 'ai_coach' && profile.aiCoachGoal) {
    context += `\n\nStated goal: "${profile.aiCoachGoal}".`;
    if (isMarathonGoal(profile.goal, profile.aiCoachGoal)) {
      context +=
        ' This is marathon training: their week already includes easy runs at a conversational pace plus one longer run, scheduled alongside strength sessions on their training days. ' +
        'Describe runs in plain language ("easy run, conversational pace", "longer run") — never heart-rate zone labels.';
    }
  }

  return context;
}
