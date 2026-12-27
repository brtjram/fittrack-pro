# Account lifecycle: password reset + account deletion

Audit findings #2 and #3 (Dec 27, 2026). Password reset used to be a fake
door ("reset link sent", nothing ever sent) and there was no way to delete an
account. Both are real now; reset email is config-driven so the app stays
honest until the email provider is set up.

## Password reset

- **Flow:** Sign in → enter email → **Forgot?** → the server emails a
  **6-digit code** → enter the code and a new password in the app (the web
  sign-in page at `/login` has the same flow). A code, not a link: it works
  when mail is read on another device and needs no deep-link plumbing.
- **Storage:** `PasswordResetToken` rows hold only the SHA-256 hash of
  `<userId>:<code>`. Codes expire after **1 hour**, are **single-use**, are
  invalidated when a new code is requested or the password is reset, and lock
  after **5 wrong guesses**. At most **3 codes per account per hour** (plus a
  best-effort per-IP throttle). New passwords are bcrypt-hashed (cost 12),
  same as registration, and web sessions are deleted on reset.
- **No enumeration:** `POST /api/auth/forgot-password` answers identically
  whether the account exists, is Google/Apple-only (no password to reset, no
  code sent), or is rate-limited. `POST /api/auth/reset-password` returns one
  generic "invalid or expired" error for every failure. The client copy tells
  social-sign-in users no code will arrive and to use that button instead.
- **Honest when unconfigured:** without `RESEND_API_KEY`, the endpoint
  returns `configured: false` and the app/web say *"Password reset isn't
  available yet…"* with a support contact. Nothing claims a code was sent.
- **Known limit:** mobile session JWTs are stateless (30 days), so resetting
  a password does not sign out phones that are already signed in. Web
  sessions are revoked. (Account deletion does cut mobile tokens off
  immediately, because every request checks the user still exists.)

### Turning email on (one-time setup)

1. Create a [Resend](https://resend.com) account and add the
   `myfittrack.pro` domain; publish the SPF/DKIM DNS records Resend shows.
2. Create an API key and set it in Vercel (Production):
   - `RESEND_API_KEY` — the key (secret; server only, never in the app).
   - `RESEND_FROM` — optional sender, defaults to
     `FitTrack Pro <support@myfittrack.pro>`; the domain must be verified.
3. Redeploy, then test with a throwaway email account: Forgot? → code
   arrives → set a new password → sign in with it.

Until step 2 is done the honest "isn't available yet" copy shows — safe to
ship the code before the Resend account exists.

## Account deletion

- **In app:** Profile → **Delete account** → type `DELETE` → final
  irreversible-warning confirmation. On success the app signs out locally.
- **Server:** `DELETE /api/account` (auth required) deletes the private
  blobs (avatar, progress photos, feedback screenshots, best-effort), fires
  the property-free `account_deleted` analytics event (respecting the
  analytics opt-out header), then explicitly deletes every user-owned row —
  profile, workouts, food, weigh-ins, coach memory/chat, tokens, feedback,
  quota/usage rows, reset codes, sessions, linked Google/Apple accounts —
  and the user row, in one transaction. See
  `src/lib/services/account-deletion-service.ts`; keep its list in sync with
  `prisma/schema.prisma` (the evals check this).
- Deletion is immediate and permanent. There is no grace period or undo.

## Legal pages

Canonical URLs used by the app: `https://myfittrack.pro/privacy` and
`https://myfittrack.pro/terms` (login legal text and Profile rows link
there). Static copies also exist at `/privacy-policy.html` and
`/terms-of-service.html`.

## Ship order

Run the migration **before** deploying the server change — the reset and
deletion routes touch the new `PasswordResetToken` table:

```bash
DATABASE_URL=... DATABASE_AUTH_TOKEN=... node scripts/migrate-fitness-tables.mjs
```

The statements are idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`), so
re-running is safe. `RESEND_API_KEY` can be set before or after; reset stays
honestly unavailable until it is set.
