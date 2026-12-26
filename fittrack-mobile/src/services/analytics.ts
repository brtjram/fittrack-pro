// Usage analytics (PostHog). Screens import from here; docs/analytics.md lists
// every event and the privacy rules.
import Constants from 'expo-constants';
import PostHog from 'posthog-react-native';
import type { PostHogOptions } from 'posthog-react-native';
import { ANALYTICS_OPT_OUT_HEADER, sanitizeAnalyticsProps } from '@fittrack/core';
import { createAnalytics } from './analytics-client';
import { getValue, saveValue } from './auth-storage';

const OPT_OUT_KEY = 'analytics_opted_out';

// Written out in full because Expo only substitutes literal EXPO_PUBLIC_ names.
// An empty key turns analytics off.
const extra = Constants.expoConfig?.extra;
const key: string = process.env.EXPO_PUBLIC_POSTHOG_KEY ?? extra?.posthogKey ?? '';
const host: string | undefined = process.env.EXPO_PUBLIC_POSTHOG_HOST || extra?.posthogHost;

type BeforeSend = Extract<PostHogOptions['before_send'], (...args: any[]) => unknown>;

// The last check on everything leaving the device, including anything the SDK
// might send by itself: only our events, with our properties and the SDK's own
// device and session ones ("$…"), and no person properties.
const onlyAllowed: BeforeSend = (event) => {
  const props = event.event === '$identify' ? {} : sanitizeAnalyticsProps(event.event, event.properties);
  if (!props) return null;
  const sdkProps = Object.fromEntries(Object.entries(event.properties ?? {})
    .filter(([name]) => name.startsWith('$') && name !== '$set' && name !== '$set_once'));
  return { ...event, properties: { ...sdkProps, ...props }, $set: undefined, $set_once: undefined };
};

const analytics = createAnalytics({
  // Autocapture of taps and screens needs <PostHogProvider>, which isn't used.
  createClient: () => (key ? new PostHog(key, {
    host,
    defaultOptIn: false, // analytics-client.ts opts in once it knows the user's choice.
    captureAppLifecycleEvents: false,
    enableSessionReplay: false,
    errorTracking: { autocapture: false },
    capturePushNotificationSubscriptions: false,
    capturePushNotificationOpened: false,
    disableSurveys: true,
    preloadFeatureFlags: false,
    disableRemoteFeatureFlags: true,
    sendFeatureFlagEvent: false,
    setDefaultPersonProperties: false,
    disableGeoip: true,
    before_send: onlyAllowed,
  }) : null),
  loadOptOut: async () => (await getValue(OPT_OUT_KEY)) === 'true',
  saveOptOut: (optedOut) => saveValue(OPT_OUT_KEY, String(optedOut)),
});

export const track = analytics.track;
export const identify = analytics.identify;
export const resetAnalytics = analytics.reset;
export const isAnalyticsOptedOut = analytics.isOptedOut;
export const setAnalyticsOptedOut = analytics.setOptedOut;

/** For coach requests: the server sends events too, and has to respect the same choice. */
export async function analyticsHeaders(): Promise<Record<string, string>> {
  return (await analytics.isOptedOut()) ? { [ANALYTICS_OPT_OUT_HEADER]: '1' } : {};
}
