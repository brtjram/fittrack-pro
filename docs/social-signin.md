# Native Apple + Google sign-in (queue item 24, phase 1)

The app gets an identity token from Apple or Google on-device and posts it to
`POST /api/auth/social`. The server verifies it against the provider's
published keys (`src/lib/social-signin.ts`) and returns the same 30-day
mobile session token as email/password login. Account resolution: linked
provider account first, then verified-email match (links, never duplicates),
then a new user. Apple private-relay emails work because repeat sign-ins
resolve by Apple's subject id, not email.

## What Bharath must do in the consoles

### Apple (required before build 38 can sign in with Apple)

1. developer.apple.com → Certificates, Identifiers & Profiles → Identifiers
   → `com.brtjram.fittrackpro`.
2. Tick **Sign in with Apple**, Save. (EAS may also prompt to sync this
   capability on the next build; accept.)
3. Nothing to put in code — tokens are verified against the bundle id
   (`APPLE_BUNDLE_ID` env overrides if it ever changes).

### Google (required for native Google; until then the app uses the web flow)

1. console.cloud.google.com → APIs & Services → Credentials → Create
   Credentials → OAuth client ID → Application type **iOS**.
2. Bundle ID: `com.brtjram.fittrackpro`. Create, copy the client ID
   (`…apps.googleusercontent.com`).
3. Put it in two places:
   - `fittrack-mobile/app.json` → `expo.extra.googleIosClientId`
     (public identifier, safe in the app), and
   - Vercel env `GOOGLE_IOS_CLIENT_ID` (so the server accepts its tokens).
4. Optional but recommended: also set `expo.extra.googleWebClientId` to the
   existing web client id (`AUTH_GOOGLE_ID`) — tokens may carry either
   audience; the server already accepts both.

The Google button automatically switches from the web flow to native once
`googleIosClientId` is non-empty in the shipped build. No client secret is
involved in the native flow.

## Notes

- Existing email/password and web-Google users keep working unchanged.
- A Google/Apple sign-in with a verified email matching an existing account
  links to that account. An Apple relay email creates a separate account
  (Apple hides the real address); linking that later needs a signed-in
  "link provider" flow, not built yet.
- Magic-link recovery is phase 2 of item 24.
