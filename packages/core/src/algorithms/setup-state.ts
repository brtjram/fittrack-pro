// The no-profile state, shared by every screen that used to improvise one
// (audit findings #1 and #10, the skip-setup trap). Skipping onboarding
// saves nothing server-side, so "no FitnessProfile yet" is a real, lasting
// state until the user finishes setup — not an error, and never a reason
// to invent a person. Pure, like onboarding.ts, so the app and the evals
// enforce the same rules:
//
// - Only a confirmed-missing profile prompts. 'unknown' (offline, server
//   error) never prompts: an existing user must not be told to set up
//   again because a fetch failed, and re-entering onboarding on a guess
//   could overwrite a real profile.
// - Targets exist only with a profile. Without one there is no target —
//   screens show what was logged and a finish-setup prompt, never 0/0
//   (Today's old rings) and never made-up numbers (Food's old 2000/180).
// - Profile sub-screen edits (Units, Split, Coach mode, …) only ever
//   update a profile that already exists on the server. Their preferences
//   live on the FitnessProfile row, so there is nowhere honest to save
//   them before setup; the screens prompt instead of fabricating stats.

import type { MacroTargets, UserProfile } from '../types';
import { calculateMacroTargets } from './macro-calculator';
import type { OnboardingState, ProfilePresence } from './onboarding';

/** Where a finish-setup prompt was shown/tapped. Keep in sync with the
 *  `source` enum for setup_prompt_* in analytics-events.ts. */
export const SETUP_PROMPT_SOURCES = ['today', 'settings', 'food', 'train', 'profile'] as const;
export type SetupPromptSource = (typeof SETUP_PROMPT_SOURCES)[number];

/** Whether the persistent "Finish setup" prompt shows for this presence. */
export function shouldShowSetupPrompt(presence: ProfilePresence): boolean {
  return presence === 'missing';
}

/**
 * The one target calculation every screen shares. Null means "no targets
 * yet" — render the no-target state, do not substitute defaults.
 */
export function macroTargetsOrNull(
  profile: UserProfile | null | undefined,
): MacroTargets | null {
  return profile ? calculateMacroTargets(profile) : null;
}

/**
 * Whether a profile sub-screen edit may save. Only a profile that came
 * from the server (it has an id) may be updated; anything else — no
 * profile, or a locally assembled stand-in — must finish setup first, so
 * a toggle can never create a fictional profile and suppress onboarding.
 */
export function canUpdateExistingProfile(
  profile: UserProfile | null | undefined,
): profile is UserProfile {
  return !!profile?.id;
}

/**
 * The onboarding state to resume when the user taps "Finish setup", or
 * null to start the flow fresh. An unfinished or skipped run resumes at
 * the step (and with the answers) it was left at; a completed run — the
 * profile was since deleted, or setup finished on another phone — starts
 * over rather than resuming at 'done' with a stale draft.
 */
export function resumeStateForSetup(
  local: OnboardingState | null,
): OnboardingState | null {
  if (!local || local.status === 'completed' || local.step === 'done') return null;
  return local;
}
