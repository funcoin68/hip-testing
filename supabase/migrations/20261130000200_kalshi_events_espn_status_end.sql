-- Kalshi events gain ESPN game status and end time (HIP-55): espn_status is
-- the ESPN scoreboard status name stored verbatim (e.g. STATUS_SCHEDULED,
-- STATUS_IN_PROGRESS, STATUS_FINAL), refreshed on every scan; espn_end_ts is
-- the game's end — ESPN's explicit end timestamp when the payload carries
-- one, else the timestamp of the first scan at which ESPN reported the game
-- completed (never overwritten by later scans). Both nullable: events with
-- no ESPN match, and events not yet completed, keep NULL (no sentinel).
-- Columns inherit the table's existing select-only RLS posture; no
-- grant/policy changes needed.

-- Idempotent: safe to re-apply against a database where kalshi_events
-- already exists; existing rows are left untouched.
alter table public.kalshi_events add column if not exists espn_status text;
alter table public.kalshi_events add column if not exists espn_end_ts timestamptz;
