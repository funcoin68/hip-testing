# Google sign-in setup — Whale Tracker (HIP-49)

Sign-in runs entirely in the web app: `web/app/auth/google/route.ts` starts
the Google OAuth flow and `web/app/auth/callback/route.ts` is the OAuth
callback — it exchanges the authorization code, validates the `id_token`, and
mints the HMAC-signed session cookie (`web/lib/session.ts`). No Supabase edge
function is involved. No credential values are committed anywhere — every
value below is set in the Google Cloud console or the Vercel dashboard.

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
   - **Authorized redirect URIs** — add the web app's callback URL:
     ```
     https://www.oddsbuddy.us/auth/callback
     ```
     For local development also add `http://localhost:3000/auth/callback`.
     (Remove any `…supabase.co/functions/v1/google-auth/callback` URI left
     over from the HIP-48 edge-function flow.)
4. Save the generated **Client ID** and **Client Secret** — they go into the
   Vercel dashboard in step 2, never into the repo.

## 2. Set the Vercel environment variables

Under **Project Settings → Environment Variables** (Production and Preview):

- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — from the OAuth client above.
- `SESSION_SECRET` — any long random string (e.g. `openssl rand -base64 48`).
  It signs both the OAuth state and the session cookie.

Redeploy the web app so the new env vars take effect.

> If you previously deployed the HIP-48 edge function, delete it from the
> Supabase project once this flow is live (`supabase functions delete
> google-auth`) — the code is gone from this repo but the deployed function
> is a separate ops step.

## 3. Verify

Against the deployed app (after passing the app's basic auth):

```bash
APP=https://www.oddsbuddy.us

# /auth/google -> 302 to accounts.google.com with redirect_uri=…/auth/callback
curl -i "$APP/auth/google"

# /auth/callback with no code -> 400 with a visible error page (never silent)
curl -i "$APP/auth/callback"

# Denied consent -> 400 error page, no cookie set, no redirect
curl -i "$APP/auth/callback?error=access_denied"

# Bogus state -> 400 state-mismatch page
curl -i "$APP/auth/callback?code=bogus&state=bogus"
```

Then, in a browser (after passing the app's basic auth): **Sign in →
Continue with Google** → complete the Google flow → you return to the app
with your name/avatar in the header, and **Settings** shows your profile.
Denying consent shows a visible error page and leaves you signed out.
**Sign out** clears the session.

Basic auth is unchanged: every request — including the sign-in flow — still
requires the `BASIC_AUTH_USER` / `BASIC_AUTH_PASSWORD` credentials first.
