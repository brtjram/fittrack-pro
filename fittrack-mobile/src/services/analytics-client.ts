// The analytics rules: what is sent, for whom, and when nothing may be. No React
// Native or SDK imports, so the evals can run it with a fake client. The real
// one is connected in analytics.ts.
import { sanitizeAnalyticsProps } from '@fittrack/core';
import type { AnalyticsProps, AppAnalyticsEvents } from '@fittrack/core';

/** The parts of the PostHog client used here. */
export interface AnalyticsClient {
  capture(event: string, props: AnalyticsProps): void;
  identify(userId: string): void;
  reset(): void;
  optIn(): unknown;
  optOut(): unknown;
}

interface AnalyticsDeps {
  /** Returns null when no key is configured. Not called while opted out. */
  createClient: () => AnalyticsClient | null;
  loadOptOut: () => Promise<boolean>;
  saveOptOut: (optedOut: boolean) => Promise<void>;
}

type TrackArgs<E extends keyof AppAnalyticsEvents> =
  Record<never, never> extends AppAnalyticsEvents[E] ? [props?: AppAnalyticsEvents[E]] : [props: AppAnalyticsEvents[E]];

export function createAnalytics({ createClient, loadOptOut, saveOptOut }: AnalyticsDeps) {
  let client: AnalyticsClient | null = null;
  let optedOut = true; // Until the saved choice is known.
  let userId: string | null = null;

  // Analytics must never break the app.
  const safely = (action: () => void) => {
    try {
      action();
    } catch (e) {
      console.warn('Analytics error:', e);
    }
  };
  const send = (event: string, props?: object) => {
    const clean = sanitizeAnalyticsProps(event, props);
    if (clean) client?.capture(event, clean);
  };

  const forgetUser = () => {
    userId = null;
    client?.reset();
    // The SDK's reset also forgets its own opt-out state.
    if (optedOut) client?.optOut();
    else client?.optIn();
  };

  const ready = Promise.resolve().then(loadOptOut).then(
    (saved) => { optedOut = saved; },
    // Unreadable, so they may have opted out: send nothing this session.
    (e) => { console.warn('Could not read the analytics setting:', e); },
  ).then(() => safely(() => {
    if (optedOut) return;
    client = createClient();
    client?.optIn();
  }));

  // Calls made before the saved choice is known wait for it, in order.
  const whenAllowed = (action: () => void) => {
    ready.then(() => { if (!optedOut) safely(action); });
  };

  return {
    track<E extends keyof AppAnalyticsEvents>(event: E, ...[props]: TrackArgs<E>): void {
      whenAllowed(() => send(event, props));
    },

    /** The internal user id only: never a name or an email. */
    identify(id: string): void {
      ready.then(() => safely(() => {
        if (id === userId) return;
        if (userId !== null) forgetUser();
        userId = id;
        if (!optedOut) client?.identify(id);
      }));
    },

    /** On sign-out. Does nothing if nobody was signed in. */
    reset(): void {
      ready.then(() => safely(() => { if (userId !== null) forgetUser(); }));
    },

    async isOptedOut(): Promise<boolean> {
      await ready;
      return optedOut;
    },

    /** Rejects if the choice couldn't be saved. */
    async setOptedOut(value: boolean): Promise<void> {
      await ready;
      if (value) {
        if (!optedOut) {
          safely(() => {
            send('analytics_opt_out_changed', { opted_out: true }); // The last event.
            client?.optOut();
          });
        }
        optedOut = true; // Takes effect even if saving fails.
        await saveOptOut(true);
        return;
      }
      await saveOptOut(false);
      if (!optedOut) return;
      optedOut = false;
      safely(() => {
        client ??= createClient();
        // Drops any identity the SDK stored before the opt-out.
        client?.reset();
        client?.optIn();
        if (userId !== null) client?.identify(userId);
        send('analytics_opt_out_changed', { opted_out: false });
      });
    },
  };
}
