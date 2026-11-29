# Curated sections for the onboarding pack (TIER 0 — human-edited)

This file is the human-owned source for the narrative sections of
docs/agent/onboarding-pack.md. Edit THIS file; the pack itself is regenerated
by scripts/build_context_pack.py (nightly workflow or manual run), which
splices these sections together with the mechanical ones (module map,
hotspots, recent decisions).

## 0. Mission
Lighter testnet experiments in Python. The repo is the practice vehicle
for the agentic delivery pipeline: pipeline infrastructure (scripts/,
.github/workflows/) lives in the same repo as the app code — keep them
conceptually separate. Everything on-chain targets the Lighter testnet ONLY, with
testnet funds (fake money). There is no mainnet code path and never should be.

Testnet wallet (MetaMask, fake money only):
`0x2C9651cBaf1CD6bA028ADe56C1D4007B4E51dBDA`.

A read-only web frontend, `web/` (Next.js 15 + TypeScript, the "Whale
Tracker"), is deployed to Vercel behind HTTP Basic auth and reports activity
surfaced by the Python services. Its env values (BASIC_AUTH_USER /
BASIC_AUTH_PASSWORD) live in the Vercel dashboard only — never in the repo.

## 2. Request lifecycle
Fresh repo (ported 2026-11-24 from the chenyujielong pipeline). Python 3.12,
src layout (`src/lighter_testing/`), pytest + ruff, GitHub Actions on a public
repo. Agent stages (3 proposal → 5 implement → 6 swarm review → 7 fix → 8b QA
evidence → 9 merge) run against Jira tickets via the same workflows as the
idiom-game practice repo; stages 8b/9b deploy jobs are DORMANT until a staging
/prod target exists (set vars.STAGING_URL to wake 8b). stage 9b also has a
`vercel-prod` job for the web app (deploy on merge); it stays DORMANT until
VERCEL_TOKEN / VERCEL_ORG_ID / VERCEL_PROJECT_ID are set. Manual/dashboard
deploy steps for the web app: docs/vercel-deploy.md.

## 3. Data model
Supabase Postgres is the persistence layer; there is no other database.

- TWO projects: staging (the stage 8b CI target) and prod (dormant — stage 9b only once it is wired). Wired refs render in the mechanical block below from the repo vars SUPABASE_STAGING_REF / SUPABASE_PROD_REF; set those vars when the projects exist.
- Migrations live in `supabase/migrations/` as `<timestamp>_name.sql` and are the only schema source. Apply to staging first (stage 8b); prod stays untouched until stage 9b wires it.
- Access is secrets-only: `SUPABASE_DB_URI` (libpq URI without an embedded password) + `SUPABASE_DB_PW`. Never commit values — `.env.example` documents the shape with empty values.
- Edge functions live in `supabase/functions/<name>/index.ts` (`hello-world` is the scaffold example).
- The mechanical blocks below are regenerated from disk on every run — trust them over this prose.

## 4. API / interface contracts
- `web/` serves HTTP (Next.js, App Router) behind HTTP Basic auth via
  `web/middleware.ts` — auth fails CLOSED (HTTP 401 on every request) when
  BASIC_AUTH_USER / BASIC_AUTH_PASSWORD are unset. Env contract:
  `web/.env.example` lists variable names only; real values are set in the
  Vercel dashboard. Deploy + verify steps: docs/vercel-deploy.md.
- (Lighter testnet API client contract lands with its first ticket.)

## 5. Conventions
- Python 3.12, src layout. Package importable as `lighter_testing` (`pip install -e ".[dev]"`).
- Tests in `tests/`, named `test_*.py`, run with `pytest` from repo root.
- Lint + format: `ruff check . && ruff format --check .` before every commit.
- Coverage: `pytest --cov=src --cov-report=json` produces `coverage.json`
  (input for scripts/check_coverage_floor.py, floor 70%).
- No private keys in the repo, ever — testnet keys come from secrets or a
  gitignored local .env.
- `scripts/` and `.github/workflows/` are pipeline infrastructure, human-owned;
  agents never edit them (stage 5/7 containment guards auto-revert).
- `web/` is a Next.js 15 + TypeScript app: verify changes with
  `cd web && npm ci && npm run lint && npm run build`. It deploys to Vercel
  with the project root set to `web/`; Basic-auth credentials and any other
  web env values live in the Vercel dashboard only — never in the repo.

## 6. Gotchas (highest-value section — fill from real incidents/reviews)
(none yet — port the chenyujielong CORRECTIONS.md ritual: one line per incident,
`YYYY-MM-DD — module — rule — source (PR#)`)

## 9. Open risks / known debt
- Vercel web app (`web/`) landed 2026-11-27; stage 9b's `vercel-prod` job stays
  DORMANT until VERCEL_TOKEN / VERCEL_ORG_ID / VERCEL_PROJECT_ID are set.
  Dashboard-only deploy steps: docs/vercel-deploy.md.
- stage 8b staging smoke checks still fail loudly until vars.STAGING_URL
  exists (unchanged).
- App code now spans Python (`src/kalshi_testing/`, `src/lighter_testing/`)
  and TypeScript (`web/`). CI gates cover Python (pytest + ruff); web
  verification today is local `npm run lint && npm run build` only — there is
  no web job in ci-pr-gates yet.
