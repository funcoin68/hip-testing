# Vercel deploy — WhaleSonar (`web/`)

The `web/` directory is a Next.js (App Router, TypeScript) app. The site is
publicly accessible — there is no authentication gate and no middleware.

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

Under **Project Settings → Environment Variables**, add the variables listed
in `web/.env.example` for **Production** and **Preview** (Google sign-in and
Supabase values — see docs/google-signin-setup.md; note that doc's verify
section still mentions the Basic-auth gate removed in HIP-101 — the site is
public now).

Values live only in the Vercel dashboard — never in the repo.

## 4. Deploy

Trigger **Deploy** from the Vercel dashboard (or push to the production
branch once the project is linked).

## 5. Verify

```bash
APP=https://<app>.vercel.app

# Unauthenticated request -> 200, no WWW-Authenticate header
curl -i "$APP/"
# expect: HTTP/2 200 and NO `WWW-Authenticate` header

# Body contains "WhaleSonar"
curl -s "$APP/" | grep "WhaleSonar"
```

Both checks must pass before the deploy is considered live.

## 6. CI/CD (stage 8b preview + stage 9b production)

The pipeline deploys `web/` itself — no git integration needed on the Vercel
side (git-connected builds would double-deploy with stage 9b; the dashboard
**Root Directory** setting only governs git builds anyway — the CLI uses the
current working directory, and the workflows `cd web` before every
pull/build/deploy).

- **stage 8b (`stage8b-qa-evidence.yml`)** — ticket branches with a
  `web/package.json` resolve to `vercel` staging mode: the branch preview is
  built and deployed on every QA-evidence run.
- **stage 9b (`stage9b-deploy-prod.yml`)** — every merge to `main` (or manual
  re-dispatch) builds `web/` from the repo and deploys to production.

> **Human follow-up required — workflows are human-owned, not changed here.**
> The smoke steps in both workflows still assert the old Basic-auth contract
> (unauthenticated → HTTP 401) and read the `BASIC_AUTH_USER` /
> `BASIC_AUTH_PASSWORD` secrets. Before the first QA-evidence run or
> merge-to-main deploy after this change, a human must update both smoke
> steps to the public-site contract (HTTP 200 unauthenticated, no
> `WWW-Authenticate` header) — or set the `SMOKE_COMMAND` repo variable,
> which both steps honor as an override — otherwise those runs go red.
>
> Once the middleware is gone the `BASIC_AUTH_USER` / `BASIC_AUTH_PASSWORD`
> credentials have no consumer: delete them from GitHub Actions secrets and
> from the Vercel dashboard so no stale credential pair lingers.

Required GitHub configuration (Settings → Secrets and variables → Actions):

- Secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` — from
  `vercel link` in `web/` (`.vercel/project.json` holds the org/project IDs).
  Wakes both deploy jobs; without them stage 8b fails loudly in `vercel` mode
  and stage 9b stays dormant.

Do **not** enable Vercel's own Deployment Protection / password on this
project — it would break the CI smokes (they would see Vercel's login page
instead of a 200).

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

The app has no middleware, so nothing blocks the `/_vercel/*` insights
script or beacon.
