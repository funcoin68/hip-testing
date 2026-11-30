-- Kalshi events gain an indexed league column (HIP-63): the /kalshi-events
-- edge function switches its Active/Finished tab filtering from a
-- LIKE-on-event_ticker series-prefix match to an equality predicate on
-- league, so the league must be persisted and indexed. Values are exactly
-- what the old string matching produced: 'NBA' for tickers starting
-- 'KXNBAGAME-', 'NFL' for 'KXNFLGAME-', NULL otherwise. The classifier in
-- src/kalshi_testing/nba_scanner.py::classify_league replicates this rule;
-- the two must stay in lockstep.

-- Idempotent: safe to re-apply against a database where kalshi_events
-- already exists; the backfill only writes rows whose league is still NULL.
alter table public.kalshi_events add column if not exists league text;

create index if not exists kalshi_events_league_idx on public.kalshi_events (league);

-- Backfill: replicate the old LIKE rule exactly. The kalshi_events
-- set_updated_at trigger is disabled around the backfill so the one-time
-- migration does not bump updated_at on every matched row (the repo treats
-- updated_at bumps as meaningful — see persistence.py's
-- untouched-when-unchanged guarantee). The trigger is re-enabled before the
-- block ends; a failure inside the block rolls the whole migration back, so
-- the trigger can never be left disabled.
do $$
declare
  nba_count int;
  nfl_count int;
  null_count int;
begin
  execute 'alter table public.kalshi_events disable trigger kalshi_events_set_updated_at';

  update public.kalshi_events set league = 'NBA'
    where league is null and event_ticker like 'KXNBAGAME-%';
  get diagnostics nba_count = row_count;

  update public.kalshi_events set league = 'NFL'
    where league is null and event_ticker like 'KXNFLGAME-%';
  get diagnostics nfl_count = row_count;

  select count(*) into null_count from public.kalshi_events where league is null;

  execute 'alter table public.kalshi_events enable trigger kalshi_events_set_updated_at';

  raise notice 'kalshi_events league backfill: NBA=% NFL=% NULL=%', nba_count, nfl_count, null_count;
end $$;
