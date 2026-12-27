import { useEffect } from 'react';
import { AppState } from 'react-native';
import { runAutoSync, startHealthAutoSync } from '../services/health-auto-sync';

// Syncs Apple Health on sign-in, on launch and whenever the app comes back to
// the foreground. runAutoSync() decides whether there is anything to do.
export function useHealthAutoSync(userId: string | undefined): void {
  useEffect(() => {
    if (!userId) return;
    const sync = () => {
      void startHealthAutoSync();
      void runAutoSync('foreground');
    };
    // iOS can launch the app in the background, where the other triggers apply.
    if (AppState.currentState !== 'background') sync();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') sync();
    });
    return () => sub.remove();
  }, [userId]);
}
