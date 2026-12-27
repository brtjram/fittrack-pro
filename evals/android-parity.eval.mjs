// Android parity Phase 1 (goal goal_af1bc25fb432): Android build boots from
// the same Expo codebase as iOS build 40. Platform guards: Apple sign-in
// hidden on Android, Google config is per-platform (Android client id
// pending), HealthKit screens degrade gracefully, auto-sync no-ops, and
// Android config (package, versionCode, permissions, EAS profiles) is set.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource } from './lib/source.mjs';

const app = JSON.parse(readSource('fittrack-mobile/app.json')).expo;
const eas = JSON.parse(readSource('fittrack-mobile/eas.json'));
const login = readSource('fittrack-mobile/src/screens/LoginScreen.tsx');
const socialAuth = readSource('fittrack-mobile/src/services/social-auth.ts');
const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
const healthScreen = readSource('fittrack-mobile/src/screens/AppleHealthScreen.tsx');
const healthkit = readSource('fittrack-mobile/src/services/healthkit.ts');
const autoSync = readSource('fittrack-mobile/src/services/health-auto-sync.ts');
const foodLog = readSource('fittrack-mobile/src/services/food-log.ts');
const notifications = readSource('fittrack-mobile/src/services/notifications.ts');
const foodHealthConfig = JSON.parse(
  readSource('fittrack-mobile/modules/food-health/expo-module.config.json'),
);
// googleAudiences is pure config; jose is stubbed (real verification is
// covered by social-signin.eval.mjs).
const { googleAudiences } = await loadApp('src/lib/social-signin.ts', {
  jose: {
    createRemoteJWKSet: () => async () => null,
    jwtVerify: async () => { throw new Error('not used here'); },
    SignJWT: class {},
  },
});

describe('android config', () => {
  it('package, versionCode and adaptive icon are set', () => {
    assert.equal(app.android.package, 'com.brtjram.fittrackpro');
    assert.ok(Number.isInteger(app.android.versionCode) && app.android.versionCode >= 40);
    assert.match(app.android.adaptiveIcon.foregroundImage, /adaptive-icon\.png$/);
  });

  it('notification permission declared; camera/photo come from plugins', () => {
    assert.ok(app.android.permissions.includes('android.permission.POST_NOTIFICATIONS'));
    const pluginNames = app.plugins.map((p) => (Array.isArray(p) ? p[0] : p));
    for (const name of ['expo-camera', 'expo-image-picker', 'expo-notifications', 'expo-secure-store']) {
      assert.ok(pluginNames.includes(name), `missing plugin ${name}`);
    }
  });

  it('EAS profiles build Android: preview APK, production AAB', () => {
    assert.equal(eas.build.preview.android.buildType, 'apk');
    assert.equal(eas.build.production.android.buildType, 'app-bundle');
    assert.equal(eas.build.preview.distribution, 'internal');
  });

  it('google client ids are per-platform config, android placeholder present', () => {
    assert.match(app.extra.googleIosClientId, /\.apps\.googleusercontent\.com$/);
    assert.ok('googleAndroidClientId' in app.extra);
    // Empty until Bharath creates the Android OAuth client; when set it must
    // be a real client id, never a placeholder string.
    assert.ok(
      app.extra.googleAndroidClientId === '' ||
        /\.apps\.googleusercontent\.com$/.test(app.extra.googleAndroidClientId),
    );
  });
});

describe('login platform guards', () => {
  it('Apple button is only offered on iOS', () => {
    assert.match(socialAuth, /export function appleSignInOffered/);
    assert.match(socialAuth, /return platform === 'ios'/);
    assert.match(login, /\{appleSignInOffered\(\) && \(/);
    // The Apple handler itself still refuses off-iOS.
    assert.match(socialAuth, /Platform\.OS !== 'ios'/);
  });

  it('googleConfigured checks this platform client id', () => {
    assert.match(socialAuth, /googleAndroidClientId/);
    assert.match(socialAuth, /platform === 'android'\) return googleAndroidClientId\.length > 0/);
    assert.match(socialAuth, /platform === 'ios'\) return googleIosClientId\.length > 0/);
    assert.match(login, /androidClientId: googleAndroidClientId \|\| undefined/);
  });

  it('unavailable-Google copy does not tell Android users to use Apple', () => {
    assert.match(login, /Please use email\.'/);
  });

  it('server accepts the Android audience when configured', () => {
    assert.deepEqual(
      googleAudiences({ GOOGLE_ANDROID_CLIENT_ID: 'android-id' }),
      ['android-id'],
    );
    assert.deepEqual(
      googleAudiences({
        GOOGLE_IOS_CLIENT_ID: 'ios-id',
        GOOGLE_ANDROID_CLIENT_ID: 'android-id',
        GOOGLE_WEB_CLIENT_ID: 'web-id',
      }),
      ['ios-id', 'android-id', 'web-id'],
    );
    assert.deepEqual(googleAudiences({}), []);
  });
});

describe('health platform guards', () => {
  it('react-native-health is lazy-required behind an iOS check', () => {
    assert.match(healthkit, /if \(Platform\.OS !== 'ios'\) return null;/);
    assert.ok(
      healthkit.indexOf("Platform.OS !== 'ios'") < healthkit.indexOf("require('react-native-health')"),
    );
  });

  it('auto-sync start/stop no-op off iOS', () => {
    const guards = autoSync.match(/if \(Platform\.OS !== 'ios'\) return;/g) ?? [];
    assert.ok(guards.length >= 2, `expected >=2 iOS guards, got ${guards.length}`);
  });

  it('food-health native module is apple-only and optional at runtime', () => {
    assert.deepEqual(foodHealthConfig.platforms, ['apple']);
    assert.match(foodLog, /Platform\.OS === 'ios' \? FoodHealth : null/);
  });

  it('health screens name Health Connect on Android, not Apple Health', () => {
    assert.match(settings, /Platform\.OS === 'ios' \? 'Apple Health' : 'Health Connect'/);
    assert.match(settings, /Coming soon on Android/);
    assert.match(healthScreen, /Health Connect sync is coming soon on Android/);
  });
});

describe('notifications on Android', () => {
  it('creates the Android notification channel before requesting permission', () => {
    assert.match(notifications, /Platform\.OS === 'android'/);
    assert.match(notifications, /setNotificationChannelAsync\('default'/);
    assert.ok(
      notifications.indexOf('setNotificationChannelAsync') <
        notifications.indexOf('requestPermissionsAsync'),
    );
  });
});
