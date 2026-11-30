-- Whale trades link to their kalshi_markets row (HIP-46): a nullable
-- kalshi_market_id foreign key, backfilled from market_ticker; pre-existing
-- rows with no matching kalshi_markets row are deleted. Nullable per ticket
-- — no NOT NULL constraint. The column inherits whale_trades' existing
-- select-only RLS posture; no grant/policy changes needed.

-- Idempotent: safe to re-apply; existing rows keep NULL until backfilled.
alter table public.whale_trades
  add column if not exists kalshi_market_id bigint references public.kalshi_markets(id);

-- Backfill from the trade's market ticker (kalshi_markets.market_ticker is
-- UNIQUE, so the join is 1:1). Only unlinked rows are touched, so re-running
-- is a no-op.
update public.whale_trades w
  set kalshi_market_id = m.id
  from public.kalshi_markets m
  where w.market_ticker = m.market_ticker
    and w.kalshi_market_id is null;

-- Ticket AC: rows with no matching kalshi_markets row are deleted, and the
-- deletion count is surfaced in the migration output.
do $$
declare
  deleted_count bigint;
begin
  delete from public.whale_trades where kalshi_market_id is null;
  get diagnostics deleted_count = row_count;
  raise notice 'HIP-46 backfill: deleted % whale_trades row(s) with no matching kalshi_markets row', deleted_count;
end
$$;
