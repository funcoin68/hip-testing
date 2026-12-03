# Agent onboarding pack — lighter-testing
<!-- GENERATED FILE — do not edit by hand. Narrative sections come from
     docs/agent/pack-curated.md; mechanical sections from git. Regenerate:
     python scripts/build_context_pack.py (nightly workflow opens the PR). -->
<!-- source commit: a308e3f · generated: 2026-12-03 · pack owner: funcoin68 -->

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

## 1. Module map
- `src/kalshi_testing/` (7 files) — Application code — kalshi_testing (Python). __init__.py, auth.py, espn_backfill.py, nba_scanner.py, persistence.py, server.py, whale_volume_backfill.py
- `src/lighter_testing/` (6 files) — Application code — lighter_testing (Python). __init__.py, api_keys.py, client.py, markets.py, order_debug.py, orders.py
- `web/` (29 files) — Web app — Next.js + TypeScript, deployed to Vercel (root dir web/), Basic-auth gated. .env.example, .gitignore, eslint.config.mjs, espn-status.test.ts, espn-status.ts, event-whale-trades.ts, game-result.test.ts, game-result.ts … (+21)
- `supabase/` (34 files) — Supabase persistence layer — config.toml, migrations/, edge functions/ (wired refs in §3). .gitignore, 20261126000000_kalshi_events.sql, 20261126000100_kalshi_markets.sql, 20261127000000_whale_trades.sql, 20261127000001_kalshi_events_url.sql, 20261128000000_kalshi_markets_winning_side.sql, 20261129000000_whale_trades_kalshi_market_id.sql, 20261130000000_users_and_sessions.sql … (+26)
- `tests/` (13 files) — pytest suite (mirrors src/). test_api_keys.py, test_client.py, test_dotenv_loading.py, test_espn_backfill.py, test_kalshi_auth.py, test_kalshi_server.py, test_markets.py, test_nba_scanner.py … (+5)
- `scripts/` (33 files) — PIPELINE glue (stage 1-10) — not app code. _pipeline_lib.py, assemble_context.py, build_context_pack.py, build_outcome_record.py, build_review_packet.py, check_coverage_floor.py, check_diff_size.py, check_merge_eligibility.py … (+25)
- `.github/workflows/` (16 files) — PIPELINE workflows — human-owned, agents never edit. ci-pr-gates.yml, conflict-resolver.yml, fix-ci.yml, onboarding-pack.yml, review-agent.yml, stage10-learn.yml, stage3-proposal.yml, stage3-respond.yml … (+8)
- `docs/agent/` (3 files) — Agent memory (this pack, CORRECTIONS.md). CORRECTIONS.md, onboarding-pack.md, pack-curated.md
- `agent/` (9 files) — Agent instruction prompts per stage. conflict-resolution-instructions.md, fix-ci-instructions.md, fix-instructions.md, implementation-instructions.md, proposal-instructions.md, proposal-template.md, review-functional.md, review-security.md … (+1)
- repo root — CLAUDE.md, SETUP.md, pyproject.toml, repo-registry.yaml, requirements.txt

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
- Edge functions live in `supabase/functions/<name>/index.ts`.
- The mechanical blocks below are regenerated from disk on every run — trust them over this prose.

### Migrations on disk (mechanical — regenerated every run; trust this over any prose above)
- `supabase/migrations/` — 13 file(s): `20261126000000_kalshi_events.sql`, `20261126000100_kalshi_markets.sql`, `20261127000000_whale_trades.sql`, `20261127000001_kalshi_events_url.sql`, `20261128000000_kalshi_markets_winning_side.sql`, `20261129000000_whale_trades_kalshi_market_id.sql`, `20261130000000_users_and_sessions.sql`, `20261130000100_users_text_ids.sql`, `20261130000200_kalshi_events_espn_status_end.sql`, `20261130000300_kalshi_events_live_state.sql`, `20261130000400_kalshi_events_league.sql`, `20261201000000_kalshi_events_whale_volumes.sql`, `20261202000000_whale_volumes_round_2dp.sql`

### Supabase layer (mechanical — regenerated every run; trust this block over any prose above)
- `supabase/config.toml` — present
- staging project ref — stage 8b CI target: `rdmbevbewhoajgvxwtzc`
- prod project ref — dormant until stage 9b wires it: `rdmbevbewhoajgvxwtzc`
- edge functions: _shared, event-whale-trades, kalshi-events, league-counts, me, whale-trades
- access is secrets-only: SUPABASE_DB_URI / SUPABASE_DB_PW (libpq URI without an embedded password + separate password var); nothing is committed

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

## 6. Gotchas (highest-value section)
(none yet — port the chenyujielong CORRECTIONS.md ritual: one line per incident,
`YYYY-MM-DD — module — rule — source (PR#)`)

## 7. Hotspots & owners
App code (most-changed first, last 90d — high churn = review carefully, keep tests close):
- `web/app/page.tsx` — 38 commits
- `src/kalshi_testing/server.py` — 31 commits
- `src/kalshi_testing/nba_scanner.py` — 30 commits
- `tests/test_nba_scanner.py` — 26 commits
- `tests/test_kalshi_server.py` — 25 commits
- `web/app/globals.css` — 19 commits
- `src/kalshi_testing/persistence.py` — 18 commits
- `tests/test_persistence.py` — 17 commits
- `supabase/config.toml` — 10 commits
- `.env.example` — 9 commits
- `web/app/layout.tsx` — 7 commits
- `supabase/functions/kalshi-events/handler.ts` — 7 commits
- `supabase/functions/kalshi-events/index.test.ts` — 7 commits
- `supabase/functions/me/index.ts` — 7 commits
- `src/lighter_testing/client.py` — 7 commits

Pipeline infrastructure (churn here = pipeline debugging, not app risk):
- `docs/agent/onboarding-pack.md` — 21 commits
- `.github/workflows/ci-pr-gates.yml` — 8 commits
- `docs/agent/pack-curated.md` — 5 commits
- `scripts/build_context_pack.py` — 5 commits
- `.github/workflows/stage5-implement.yml` — 5 commits

Owner: single service `lighter-testing` (repo-registry.yaml), owner funcoin68, risk tier 3. `.github/workflows/` is human-owned — workflow diffs from an agent are auto-reverted.

## 8. Recent decisions (rolling, last 90 days, from git log)
- 2026-12-02 — fix(kalshi): fetch ESPN FCS scoreboard (groups=81) alongside default CFB scoreboard
- 2026-12-02 — fix(web): color pre/post-tip trade numbers like largest-trade number
- 2026-12-02 — chore: regenerate onboarding pack (2026-12-02)
- 2026-12-02 — fix(web): map all mid-game ESPN statuses to live on event cards
- 2026-12-01 — feat(web): add ET game start time with ordinal date to whale tape title
- 2026-12-01 — feat(web): add Vercel Web Analytics to root layout
- 2026-12-01 — fix(web): show away/home whale volumes + ratio bar on mobile game cards
- 2026-12-01 — fix(event-whale-trades): re-export corsHeaders for index.ts
- 2026-12-01 — feat(web): add whale logo to header and favicon
- 2026-12-01 — feat(web): wire game expansion to event-whale-trades edge function with 20s cache
- 2026-12-01 — feat(event-whale-trades): new edge function serving per-event yes-normalized whale trades
- 2026-12-01 — agent: address review comments (round 1)
- 2026-12-01 — feat(web): show away/home whale volume separately on game cards
- 2026-12-01 — chore(supabase): remove unused hello-world scaffold edge function
- 2026-12-01 — feat(web): render header settings control as toothed cog SVG matching bell style
- 2026-12-01 — feat(league-counts): cache responses for 5 minutes in-function + Cache-Control header
- 2026-12-01 — feat(web): encode league/tab/expanded-game state in shareable URL params
- 2026-12-01 — chore: regenerate onboarding pack (2026-12-01)
- 2026-12-01 — feat(web): show period, clock, and live scores on active event cards
- 2026-12-01 — feat(kalshi-events): serve ESPN live state (period, clock, scores) additively
- (17 git-log entries omitted — subject contains a substring the repo bans from agent-facing docs; see `git log`)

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

---
## Verification
Before claiming a task done, the agent must have run: `pytest` and
`ruff check .` on its diff. Coverage gate input: `pytest --cov=src --cov-report=json` (coverage.json).
Stale-pack warning: if this file is older than 14 days relative to repo HEAD,
distrust section 8 and re-derive from git log.
