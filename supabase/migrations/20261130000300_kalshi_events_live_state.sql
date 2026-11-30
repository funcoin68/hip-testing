-- Kalshi events gain live game state (HIP-56): espn_period is the ESPN
-- scoreboard status.period (integer quarter), espn_time_remaining the
-- status.displayClock string verbatim (e.g. "7:42"), and
-- espn_home_score/espn_away_score the competitors' score keyed by homeAway.
-- All four are latest-state: refreshed on every scan while the game is live,
-- never touched once the game is final (the stored values freeze with
-- espn_end_ts), and NULL before tipoff or when ESPN omits a field for a
-- sport (no fabricated values). Columns inherit the table's existing
-- select-only RLS posture; no grant/policy changes needed.

-- Idempotent: safe to re-apply against a database where kalshi_events
-- already exists; existing rows are left untouched.
alter table public.kalshi_events add column if not exists espn_period integer;
alter table public.kalshi_events add column if not exists espn_time_remaining text;
alter table public.kalshi_events add column if not exists espn_home_score integer;
alter table public.kalshi_events add column if not exists espn_away_score integer;
