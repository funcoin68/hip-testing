-- Per-game home/away whale volume aggregates (HIP-75): running dollar totals
-- of whale trade notional per outcome side on the parent event. Taker YES on
-- a side adds contracts x raw taker-side price to that side's total; taker NO
-- flips the side (NO on home -> away total) at the SAME raw price — the side
-- flips, the price never does (HIP-72). Maintained by the kalshi server on
-- every persisted whale trade and recomputed from whale_trades by the manual
-- backfill (src/kalshi_testing/whale_volume_backfill.py). Existing rows
-- default to 0 until the backfill runs. Columns inherit the table's
-- select-only RLS posture; no grant/policy changes needed.

-- Idempotent: safe to re-apply; existing rows keep their stored totals.
alter table public.kalshi_events
  add column if not exists whale_home_volume numeric not null default 0,
  add column if not exists whale_away_volume numeric not null default 0;
