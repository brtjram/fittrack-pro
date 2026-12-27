// Native Apple / Google sign-in (queue item 24 phase 1).
//
// Apple: the system sheet (Face ID) returns an identity token; the server
// verifies it and issues the usual mobile session token.
// Google: expo-auth-session with the iOS OAuth client id from app.json
// extra.googleIosClientId, native OS sheet only — no web fallback. If the
// client id is missing, googleConfigured() is false and the login screen
// shows Google as unavailable.
import { Platform } from 'react-native';
import * as AppleAuthentication from 'expo-apple-authentication';
import Constants from 'expo-constants';
import { loginWithSocial, type SocialLoginResult } from './api';

export type SocialOutcome =
  | { status: 'signed_in'; result: SocialLoginResult }
  | { status: 'cancelled' }
  | { status: 'unconfigured' };

const extra = Constants.expoConfig?.extra;
export const googleIosClientId: string =
  process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID ?? extra?.googleIosClientId ?? '';
export const googleWebClientId: string =
  process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ?? extra?.googleWebClientId ?? '';

export function googleConfigured(): boolean {
  return googleIosClientId.length > 0;
}

export async function signInWithApple(): Promise<SocialOutcome> {
  if (Platform.OS !== 'ios' || !(await AppleAuthentication.isAvailableAsync())) {
    return { status: 'unconfigured' };
  }
  let credential: AppleAuthentication.AppleAuthenticationCredential;
  try {
    credential = await AppleAuthentication.signInAsync({
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
      ],
    });
  } catch (e: unknown) {
    // User dismissed the sheet — not an error worth showing.
    if ((e as { code?: string })?.code === 'ERR_REQUEST_CANCELED') {
      return { status: 'cancelled' };
    }
    throw e;
  }
  if (!credential.identityToken) {
    throw new Error('Apple sign-in did not return a token. Please try again.');
  }
  // Apple sends the name only on the very first sign-in.
  const name = [credential.fullName?.givenName, credential.fullName?.familyName]
    .filter(Boolean)
    .join(' ')
    .trim();
  const result = await loginWithSocial('apple', credential.identityToken, name || undefined);
  return { status: 'signed_in', result };
}

/** Exchange a Google ID token (from the auth-session hook) for a session. */
export async function exchangeGoogleIdToken(idToken: string): Promise<SocialLoginResult> {
  return loginWithSocial('google', idToken);
}
