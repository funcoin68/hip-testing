# Vercel deploy — WhaleSonar (`web/`)

The `web/` directory is a Next.js (App Router, TypeScript) app protected by
HTTP Basic auth via `web/middleware.ts`. Credentials come from the
`BASIC_AUTH_USER` / `BASIC_AUTH_PASSWORD` environment variables; if either is
unset the app fails closed and serves nothing (HTTP 401 on every request).

No credential values are committed anywhere. `web/.env.example` lists variable
names only — set real values in the Vercel dashboard.

## 1. Import the repo

1. In the Vercel dashboard: **Add New… → Project**.
2. Import `funcoin68/hip-testing` from GitHub.

## 2. Set the Root Directory

- In the import screen (or later under **Project Settings → General**), set
  **Root Directory** to `web`.
- Framework preset: **Next.js** (auto-detected).

## 3. Set environment variables

Under **Project Settings → Environment Variables**, add for **Production**
and **Preview**:

- `BASIC_AUTH_USER` — the basic-auth username (e.g. `admin`)
- `BASIC_AUTH_PASSWORD` — the basic-auth password

Values live only in the Vercel dashboard — never in the repo.

## 4. Deploy

Trigger **Deploy** from the Vercel dashboard (or push to the production
branch once the project is linked).

## 5. Verify

```bash
APP=https://<app>.vercel.app

# No credentials -> 401 with WWW-Authenticate: Basic
curl -i "$APP/"
# expect: HTTP/2 401 and header `WWW-Authenticate: Basic realm="whale-tracker"`

# Wrong credentials -> 401
curl -i -u admin:wrong "$APP/"
# expect: HTTP/2 401

# Correct credentials -> 200, body contains "WhaleSonar"
curl -s -u "$BASIC_AUTH_USER:$BASIC_AUTH_PASSWORD" "$APP/" | grep "WhaleSonar"

# Unset-env behavior: on a preview deployment with the env vars removed,
# every request to / must still be denied (non-2xx).
```

All four checks must pass before the deploy is considered live.

## 6. CI/CD (stage 8b preview + stage 9b production)

The pipeline deploys `web/` itself — no git integration needed on the Vercel
side (git-connected builds would double-deploy with stage 9b; the dashboard
**Root Directory** setting only governs git builds anyway — the CLI uses the
current working directory, and the workflows `cd web` before every
pull/build/deploy).

- **stage 8b (`stage8b-qa-evidence.yml`)** — ticket branches with a
  `web/package.json` resolve to `vercel` staging mode: the branch preview is
  built and deployed on every QA-evidence run, and the smoke step asserts the
  basic-auth contract (401 unauthenticated; 200 with credentials when the
  `BASIC_AUTH_*` secrets below are set).
- **stage 9b (`stage9b-deploy-prod.yml`)** — every merge to `main` (or manual
  re-dispatch) builds `web/` from the repo and deploys to production, then runs
  the same 401/200 smoke contract against the prod URL.

Required GitHub configuration (Settings → Secrets and variables → Actions):

- Secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` — from
  `vercel link` in `web/` (`.vercel/project.json` holds the org/project IDs).
  Wakes both deploy jobs; without them stage 8b fails loudly in `vercel` mode
  and stage 9b stays dormant.
- Secrets `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD` — **must match the values in
  the Vercel dashboard**. They exist only so CI can assert the authenticated
  200 path; without them both smokes assert the fail-closed 401 only.

Do **not** also enable Vercel's own Deployment Protection / password on this
project — the app-level middleware already gates everything, and a second
login layer would break the CI smokes (they would see Vercel's login page
instead of a 401).

## Web Analytics (human steps)

The app ships with `@vercel/analytics` wired into the root layout
(`web/app/layout.tsx`), so every page loads Vercel's insights script in
production. Web Analytics itself is enabled per-project in the Vercel
dashboard — no env vars or code changes are needed:

1. Vercel dashboard → this project → **Analytics** tab → **Enable Web
   Analytics**.
2. Redeploy production (dashboard **Redeploy**, or merge — stage 9b deploys on
   merge once the VERCEL_* secrets are set).
3. Verify: open the deployed app, then confirm page-view events appear in the
   dashboard's **Analytics** tab.

The basic-auth middleware excludes `/_vercel/*` from its matcher, so the
insights script and beacon are never blocked by the app's 401 gate.
