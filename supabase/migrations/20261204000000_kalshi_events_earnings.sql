-- Earnings events (HIP-106): KXEARNINGSMENTION* events carry no away/home
-- teams — they are company earnings-call mention markets — so the teams
-- columns relax to nullable, and the event gains the two earnings fields:
-- event_date (the earnings-call date parsed from the ticker suffix) and
-- company_ticker (the company code embedded in the per-company series
-- ticker, e.g. NVDA in KXEARNINGSMENTIONNVDA-27FEB24). Both stay NULL on
-- every sports row. league already exists and is indexed
-- (20261130000400_kalshi_events_league.sql); 'EARNINGS' is just a new value
-- written by ingestion — no backfill, same precedent as CFB.

-- Idempotent: safe to re-apply; drop not null is a no-op once nullable, and
-- add column if not exists leaves existing columns (and their NULLs) alone.
alter table public.kalshi_events alter column away_team drop not null;
alter table public.kalshi_events alter column home_team drop not null;
alter table public.kalshi_events add column if not exists event_date date;
alter table public.kalshi_events add column if not exists company_ticker text;
