// Re-entering guided setup after it was skipped (audit finding #1).
// Onboarding lives outside the navigator (the App gate), so screens deep
// in the tabs/stacks ask through this context instead of navigating.
// App provides the real implementation: it re-checks that no profile
// exists yet, resumes the saved draft, and flips the gate back to the
// flow. The default no-op only covers rendering outside that provider.
import { createContext, useContext } from 'react';
import type { SetupPromptSource } from '@fittrack/core';

export type FinishSetup = (source: SetupPromptSource) => void;

export const FinishSetupContext = createContext<FinishSetup>(() => {});

export function useFinishSetup(): FinishSetup {
  return useContext(FinishSetupContext);
}
