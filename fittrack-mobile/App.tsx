import React, { useRef, useEffect, useState, useCallback } from 'react';
import { StatusBar, ActivityIndicator, View, Alert } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useFonts } from 'expo-font';
import { AuthProvider, useAuth } from './src/hooks/useAuth';
import { AvatarProvider } from './src/hooks/useAvatar';
import { useTheme } from './src/theme/useTheme';
import { useNotifications } from './src/hooks/useNotifications';
import { useHealthAutoSync } from './src/hooks/useHealthAutoSync';
import { ErrorBoundary } from './src/components/ErrorBoundary';
import { NetworkStatus } from './src/components/NetworkStatus';
import { FeedbackPrompts } from './src/components/FeedbackPrompts';
import { AppNavigator } from './src/navigation/AppNavigator';
import { LoginScreen } from './src/screens/LoginScreen';
import { OnboardingScreen } from './src/screens/OnboardingScreen';
import { loadOnboardingState, saveOnboardingState } from './src/services/onboarding';
import { fetchProfilePresence } from './src/services/api';
import { DEFAULT_ONBOARDING_DRAFT, decideOnboarding, resumeStateForSetup } from '@fittrack/core';
import type { OnboardingState, SetupPromptSource } from '@fittrack/core';
import { FinishSetupContext } from './src/hooks/useFinishSetup';
import { FontAssets, Fonts } from './src/theme/fonts';
import { identify, resetAnalytics, track } from './src/services/analytics';
import { startHealthAutoSync } from './src/services/health-auto-sync';

// Not in a component: iOS also launches the app in the background to sync, and
// importing the file is what defines the background task.
void startHealthAutoSync();

function AppContent() {
  const { user, loading } = useAuth();
  const { colors, isDark } = useTheme();
  const navigationRef = useRef<any>(null);
  const userId = user?.id;

  // First-run onboarding gate (queue item 31): a signed-in account with no
  // FitnessProfile yet — or an unfinished run saved on this phone — gets the
  // guided flow instead of landing in the app to find Profile themselves.
  // Existing users (profile present, or completed/skipped on this phone) go
  // straight in; a failed profile check defers to the next launch rather
  // than blocking anyone. See decideOnboarding in @fittrack/core. Skipping
  // is no longer a trap: until a profile exists, Today/Food/Train/Settings
  // show a persistent "Finish setup" prompt that re-enters this flow via
  // requestFinishSetup below.
  const [gate, setGate] = useState<'checking' | 'onboarding' | 'app'>('checking');
  const [onboardingState, setOnboardingState] = useState<OnboardingState | null>(null);
  const [openCoachAfter, setOpenCoachAfter] = useState(false);
  // Bumped to remount the app when a finish-setup tap finds the profile
  // already exists (finished on another device): the prompt that was
  // tapped is stale, and a fresh mount reloads every screen without it.
  const [appEpoch, setAppEpoch] = useState(0);
  const gateCheckedFor = useRef<string | null>(null);

  // "Finish setup" re-entry (audit finding #1): skipping onboarding used
  // to be permanent — no prompt anywhere led back. Screens ask through
  // FinishSetupContext; here we re-check presence before showing the
  // flow, so a profile completed elsewhere is never overwritten by a
  // stale local draft, and a failed check asks the user to retry rather
  // than guessing. The saved draft resumes where it was left.
  const requestFinishSetup = useCallback(async (source: SetupPromptSource) => {
    track('setup_prompt_tapped', { source });
    if (!userId) return;
    const presence = await fetchProfilePresence();
    if (presence === 'exists') {
      void saveOnboardingState(userId, {
        status: 'completed', step: 'done', draft: DEFAULT_ONBOARDING_DRAFT,
      });
      setAppEpoch((n) => n + 1);
      return;
    }
    if (presence === 'unknown') {
      Alert.alert(
        'Couldn’t check your setup',
        'Check your connection and tap Finish setup again.',
      );
      return;
    }
    const local = await loadOnboardingState(userId);
    setOnboardingState(resumeStateForSetup(local));
    setGate('onboarding');
  }, [userId]);

  useEffect(() => {
    if (!userId) {
      gateCheckedFor.current = null;
      setGate('checking');
      return;
    }
    if (gateCheckedFor.current === userId) return;
    gateCheckedFor.current = userId;
    setGate('checking');
    let cancelled = false;
    (async () => {
      const local = await loadOnboardingState(userId);
      if (cancelled) return;
      if (local && local.status !== 'in_progress') {
        setGate('app');
        return;
      }
      if (local?.status === 'in_progress') {
        setOnboardingState(local);
        setGate('onboarding');
        return;
      }
      const presence = await fetchProfilePresence();
      if (cancelled) return;
      if (decideOnboarding(null, presence) === 'show') {
        setOnboardingState(null);
        setGate('onboarding');
      } else {
        // Existing user (or could not tell): remember it so later launches
        // do not wait on the check. 'unknown' is not remembered — the next
        // launch checks again, so a new user offline once still onboards.
        if (presence === 'exists') {
          void saveOnboardingState(userId, {
            status: 'completed', step: 'done', draft: DEFAULT_ONBOARDING_DRAFT,
          });
        }
        setGate('app');
      }
    })();
    return () => { cancelled = true; };
  }, [userId]);

  useEffect(() => {
    if (gate !== 'app' || !openCoachAfter) return;
    setOpenCoachAfter(false);
    const timer = setTimeout(() => navigationRef.current?.navigate('Coach'), 60);
    return () => clearTimeout(timer);
  }, [gate, openCoachAfter]);

  // Register push token, set up local reminders, handle notification taps.
  // Held until onboarding is done so the permission ask happens in context
  // on the permissions step, not over the welcome screen.
  useNotifications(navigationRef, gate === 'app');
  useEffect(() => {
    if (loading) return;
    if (userId) identify(userId);
    else resetAnalytics();
  }, [loading, userId]);

  useHealthAutoSync(userId);

  // The route's name only: its params can hold health data.
  const lastScreen = useRef<string | undefined>(undefined);
  const [currentScreen, setCurrentScreen] = useState<string | undefined>(undefined);
  const trackScreen = () => {
    const screen: string | undefined = navigationRef.current?.getCurrentRoute()?.name;
    if (screen && screen !== lastScreen.current) track('screen_viewed', { screen });
    lastScreen.current = screen;
    setCurrentScreen(screen);
  };

  if (loading || (user && gate === 'checking')) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.background }}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <NavigationContainer
      ref={navigationRef}
      onReady={trackScreen}
      onStateChange={trackScreen}
      theme={{
        dark: isDark,
        colors: {
          primary: colors.primary,
          background: colors.background,
          card: colors.card,
          text: colors.foreground,
          border: colors.border,
          notification: colors.primary,
        },
        fonts: {
          regular: { fontFamily: Fonts.sans, fontWeight: '400' as const },
          medium: { fontFamily: Fonts.sansMedium, fontWeight: '500' as const },
          bold: { fontFamily: Fonts.sansSemiBold, fontWeight: '600' as const },
          heavy: { fontFamily: Fonts.sansBold, fontWeight: '700' as const },
        },
      }}
    >
      <StatusBar barStyle={isDark ? 'light-content' : 'dark-content'} />
      <NetworkStatus />
      {!user ? (
        <LoginScreen />
      ) : gate === 'onboarding' ? (
        <OnboardingScreen
          user={user}
          initialState={onboardingState}
          onFinished={(destination) => {
            setOpenCoachAfter(destination === 'coach');
            setGate('app');
          }}
          onSkipped={() => setGate('app')}
        />
      ) : (
        <FinishSetupContext.Provider value={requestFinishSetup}>
          <AppNavigator key={appEpoch} />
        </FinishSetupContext.Provider>
      )}
      {user && gate === 'app' ? <FeedbackPrompts userId={userId} screen={currentScreen} navigationRef={navigationRef} /> : null}
    </NavigationContainer>
  );
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts(FontAssets);
  if (fontError) console.error('[fonts] failed to load', fontError);

  // The root component mounts once, so this is once per launch.
  useEffect(() => { track('app_opened'); }, []);

  if (!fontsLoaded) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0E0D0B' }}>
        <ActivityIndicator size="large" color="#F59148" />
      </View>
    );
  }

  return (
    <ErrorBoundary>
      <SafeAreaProvider>
        <AuthProvider>
          <AvatarProvider>
            <AppContent />
          </AvatarProvider>
        </AuthProvider>
      </SafeAreaProvider>
    </ErrorBoundary>
  );
}
