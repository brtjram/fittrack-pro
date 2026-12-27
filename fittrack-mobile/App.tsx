import React, { useRef, useEffect, useState } from 'react';
import { StatusBar, ActivityIndicator, View } from 'react-native';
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

  // Register push token, set up local reminders, handle notification taps
  useNotifications(navigationRef);

  const userId = user?.id;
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

  if (loading) {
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
      {user ? <AppNavigator /> : <LoginScreen />}
      {user ? <FeedbackPrompts userId={userId} screen={currentScreen} navigationRef={navigationRef} /> : null}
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
