// Onboarding progress storage. Rules live in @fittrack/core
// (algorithms/onboarding.ts); this file is per-user persistence, so a second
// account on the same phone gets its own flow and its own resume point.
// The draft holds the user's answers on-device in SecureStore only — it is
// saved to the server (as their profile) at the plan step, and a skipped
// flow saves nothing server-side.
import type { OnboardingState } from '@fittrack/core';
import { sanitizeOnboardingState } from '@fittrack/core';
import { getValue, saveValue, removeValue } from './auth-storage';

const stateKey = (userId: string) => `onboarding_state_${userId}`;

export async function loadOnboardingState(userId: string): Promise<OnboardingState | null> {
  try {
    const raw = await getValue(stateKey(userId));
    if (raw) return sanitizeOnboardingState(JSON.parse(raw));
  } catch { /* corrupt state just starts fresh */ }
  return null;
}

export async function saveOnboardingState(userId: string, state: OnboardingState): Promise<void> {
  try {
    await saveValue(stateKey(userId), JSON.stringify(state));
  } catch { /* resume is best-effort; the flow itself must not break */ }
}

export async function clearOnboardingState(userId: string): Promise<void> {
  try {
    await removeValue(stateKey(userId));
  } catch { /* ignore */ }
}
