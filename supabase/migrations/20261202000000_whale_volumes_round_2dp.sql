-- Round pre-existing per-event whale volume rows to 2 decimal places
-- (HIP-77). The live write path and the backfill now round every write with
-- Postgres round(numeric, 2) (half-away-from-zero — half-up for these
-- non-negative totals); this migration brings rows written before that
-- change to the same invariant so the kalshi-events edge function never
-- serves more than 2 decimals. Columns stay plain numeric — no typmod, no
-- table rewrite.
--
-- Reports rather than silently skips (CLAUDE.md rule 12): each row updates
-- inside its own exception sub-block; a failure raises a warning naming the
-- row id and the error, and any failure count aborts the migration so
-- mixed-precision rows cannot be left behind unnoticed. Idempotent: a
-- re-run matches zero rows.

do $$
declare
  r record;
  updated_count int := 0;
  failed_count int := 0;
begin
  for r in
    select id from public.kalshi_events
    where whale_home_volume <> round(whale_home_volume, 2)
       or whale_away_volume <> round(whale_away_volume, 2)
  loop
    begin
      update public.kalshi_events
      set whale_home_volume = round(whale_home_volume, 2),
          whale_away_volume = round(whale_away_volume, 2)
      where id = r.id;
      updated_count := updated_count + 1;
    exception when others then
      failed_count := failed_count + 1;
      raise warning 'whale volume round-2dp: could not update kalshi_events row %: %',
        r.id, sqlerrm;
    end;
  end loop;
  raise notice 'whale volume round-2dp: % rows rounded, % failed', updated_count, failed_count;
  if failed_count > 0 then
    raise exception 'whale volume round-2dp: % row(s) could not be rounded — aborting instead of leaving mixed-precision rows', failed_count;
  end if;
end $$;
