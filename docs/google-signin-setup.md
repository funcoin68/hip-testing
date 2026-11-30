# Google sign-in setup — Whale Tracker (HIP-48)

Sign-in is a Supabase edge function (`supabase/functions/google-auth/`) that
runs the Google OAuth flow and mints an HMAC-signed session token; the web app
verifies that token with a shared secret and stores it in an httpOnly cookie.
No credential values are committed anywhere — every value below is set in the
Google Cloud console, `supabase secrets`, or the Vercel dashboard.

## 1. Create the Google Cloud OAuth client

1. In the [Google Cloud console](https://console.cloud.google.com/), create (or
   select) a project.
2. **APIs & Services → OAuth consent screen**: configure the consent screen
   (External, app name, support email). While the app is in "Testing" mode,
   only listed test users can sign in — add the Google accounts you will test
   with, or publish the app.
3. **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Name: `whale-tracker`
   - **Authorized redirect URIs** — add the edge function's callback URL:
     ```
     https://<project-ref>.supabase.co/functions/v1/google-auth/callback
     ```
     (`<project-ref>` is the Supabase project ref — see `supabase link` /
     the repo's `SUPABASE_*_REF` configuration.)
4. Save the generated **Client ID** and **Client Secret** — they go into
   Supabase secrets in step 2, never into the repo.

## 2. Set the Supabase edge-function secrets

```bash
supabase secrets set \
  GOOGLE_CLIENT_ID="<client-id from step 1>" \
  GOOGLE_CLIENT_SECRET="<client-secret from step 1>" \
  SESSION_SECRET="<random 32+ byte secret>" \
  APP_URL="https://<app>.vercel.app"
```

- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — from the OAuth client above.
- `SESSION_SECRET` — any long random string (e.g. `openssl rand -base64 48`).
  It signs the session token; the web app must use the **same** value.
- `APP_URL` — the public origin of the deployed Whale Tracker (no trailing
  slash); the function redirects there after sign-in.

Deploy the function:

```bash
supabase functions deploy google-auth
```

`supabase/config.toml` sets `verify_jwt = false` for this function (Google
redirects carry no JWT), so the deploy needs no extra flags.

## 3. Set the Vercel environment variables

Under **Project Settings → Environment Variables** (Production and Preview):

- `NEXT_PUBLIC_GOOGLE_AUTH_URL` —
  `https://<project-ref>.supabase.co/functions/v1/google-auth/start`
- `SESSION_SECRET` — the **same** value set in step 2.

Redeploy the web app so the new env vars take effect
(`NEXT_PUBLIC_*` values are baked in at build time).

## 4. Verify

```bash
FN=https://<project-ref>.supabase.co/functions/v1/google-auth

# /start -> 302 to accounts.google.com
curl -i "$FN/start"

# /callback with no code -> 400 with a visible error page (never silent)
curl -i "$FN/callback"

# /callback with a bogus code -> non-2xx with the Google error surfaced
curl -i "$FN/callback?code=bogus&state=bogus"
```

Then, in a browser (after passing the app's basic auth): **Sign in →
Continue with Google** → complete the Google flow → you return to the app
with your name/avatar in the header, and **Settings** shows your profile.
**Sign out** clears the session.

Basic auth is unchanged: every request — including the sign-in flow — still
requires the `BASIC_AUTH_USER` / `BASIC_AUTH_PASSWORD` credentials first.
