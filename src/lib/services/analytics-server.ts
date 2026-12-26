import { sanitizeAnalyticsProps, type ServerAnalyticsEvents } from '@fittrack/core';

// A public, write-only project key: the same one ships in the app (app.json).
const PUBLIC_KEY = 'phc_x59aSfZZWjyWzZLhooDDEKn8eB7dVVLRv8agEETjj2ut';
const DEFAULT_HOST = 'https://us.i.posthog.com';
const TIMEOUT_MS = 3000;

/**
 * Sends one usage event to PostHog. Fire and forget: don't await it on a path
 * the user is waiting for. The promise never rejects; failures are only logged.
 * Only properties on the shared allowlist are sent (see docs/analytics.md).
 */
export async function captureServerEvent<E extends keyof ServerAnalyticsEvents>(
  userId: string,
  event: E,
  props: ServerAnalyticsEvents[E],
): Promise<void> {
  try {
    const apiKey = process.env.POSTHOG_KEY ?? PUBLIC_KEY;
    const properties = sanitizeAnalyticsProps(event, props);
    if (!apiKey || !userId || !properties) return;

    const host = (process.env.POSTHOG_HOST || DEFAULT_HOST).replace(/\/+$/, '');
    const res = await fetch(`${host}/capture/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        event,
        distinct_id: userId,
        // Without this PostHog would record our server's location as the user's.
        properties: { ...properties, $geoip_disable: true },
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) console.warn(`[analytics] PostHog returned ${res.status}`);
  } catch (err) {
    console.warn('[analytics] Could not send event:', err);
  }
}
