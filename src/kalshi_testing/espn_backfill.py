"""One-off backfill of ESPN status/end time onto recent ``kalshi_events`` rows (HIP-55).

Rows created in the trailing 48 hours are matched against the league's
public ESPN scoreboard — the same per-date worker the scanner uses — on the
scanner's key shape: (ET game date from ``espn_start_ts``, away/home pair).
Matched rows are updated in place: ``espn_status`` is always refreshed, and
``espn_end_ts`` follows the scanner's first-seen-completed rule (a stored
end is never overwritten; a completed game with no stored end gets the
explicit ESPN end when the payload carries one, else this run's time).
Rows with no ESPN match — or nothing to match on (no league prefix in the
ticker, no scheduled start, no teams) — are left NULL and counted in the
run summary.

Run manually with ``python -m kalshi_testing.espn_backfill``. It is not
wired into the server loop: the ticket asks for a reported run, not a
daemon.
"""

from __future__ import annotations

import sys
from datetime import UTC, date, datetime, timedelta

from kalshi_testing import persistence
from kalshi_testing.nba_scanner import (
    _EASTERN,
    CFB,
    NBA,
    NFL,
    EspnFetchError,
    EspnGame,
    LeagueConfig,
    _espn_game,
    _fetch_espn_scoreboard,
)

# Rows created within this window before the run are backfilled.
BACKFILL_WINDOW = timedelta(hours=48)

_LEAGUES = (NBA, NFL, CFB)

_ROW_FIELDS = (
    "id",
    "event_ticker",
    "espn_start_ts",
    "away_team",
    "home_team",
    "espn_status",
    "espn_end_ts",
)


def fetch_events_for_espn_backfill(conn, cutoff: datetime) -> list[dict]:
    """``kalshi_events`` rows created at or after ``cutoff`` (callers pass
    now-48h), with the fields the ESPN match and update need."""
    rows = conn.execute(
        "select id, event_ticker, espn_start_ts, away_team, home_team, espn_status, espn_end_ts "
        "from kalshi_events where created_at >= %s",
        (cutoff,),
    ).fetchall()
    return [dict(zip(_ROW_FIELDS, row, strict=True)) for row in rows]


def _league_for_ticker(event_ticker: str) -> LeagueConfig | None:
    """The league whose series prefix the ticker carries, else ``None``."""
    for league in _LEAGUES:
        if event_ticker.startswith(league.series_ticker):
            return league
    return None


def _as_aware_datetime(value) -> datetime | None:
    """Normalize a timestamptz value (datetime from the driver, or an ISO
    string) to an aware datetime; a naive value is treated as UTC, matching
    ``persistence._iso_to_datetime``."""
    if value is None:
        return None
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _match_key(row: dict) -> tuple[date, frozenset[str]] | None:
    """The (ET date, team pair) key for one row — the same shape the scanner
    matches on — or ``None`` when the row has nothing to key on (no league
    prefix, no scheduled start, or no teams)."""
    if _league_for_ticker(row["event_ticker"]) is None:
        return None
    start = _as_aware_datetime(row["espn_start_ts"])
    if start is None or not row["away_team"] or not row["home_team"]:
        return None
    return start.astimezone(_EASTERN).date(), frozenset((row["away_team"], row["home_team"]))


def _candidate_end(game: EspnGame, now: datetime) -> datetime | None:
    """The end-time candidate for a matched game: the explicit ESPN end when
    present, else the run's time when ESPN reports the game completed, else
    ``None`` (not yet completed — NULL, no sentinel)."""
    if game.end_ts is not None:
        return _as_aware_datetime(game.end_ts)
    if game.completed:
        return now
    return None


def backfill_espn_status(conn, now: datetime) -> dict[str, int]:
    """Backfill ``espn_status``/``espn_end_ts`` on rows created in the
    trailing 48 hours and print a matched/updated/unmatched summary.

    The status is rewritten on every matched row whose stored value differs;
    the end time follows the first-seen-completed rule, so a second run over
    the same window changes nothing. Returns the counts as
    ``{"matched", "updated", "unmatched"}``. An ESPN fetch failure raises
    ``EspnFetchError`` — a partial backfill is never reported as success.
    """
    rows = fetch_events_for_espn_backfill(conn, now - BACKFILL_WINDOW)
    keyed = [(row, _match_key(row)) for row in rows]
    # LeagueConfig carries a dict field and is unhashable, so the games map
    # is keyed by series ticker.
    games_by_league: dict[str, dict[tuple[date, frozenset[str]], EspnGame]] = {}
    for league in _LEAGUES:
        dates = sorted(
            {
                key[0]
                for row, key in keyed
                if key is not None and row["event_ticker"].startswith(league.series_ticker)
            }
        )
        games: dict[tuple[date, frozenset[str]], EspnGame] = {}
        for game_date in dates:
            payload = _fetch_espn_scoreboard(
                game_date.strftime("%Y%m%d"), league.espn_scoreboard_url
            )
            entries = payload.get("events") if isinstance(payload, dict) else None
            if not isinstance(entries, list):
                raise EspnFetchError("ESPN scoreboard returned a malformed payload")
            for entry in entries:
                et_date, pair, game = _espn_game(entry)
                games[(et_date, pair)] = game
        games_by_league[league.series_ticker] = games
    matched = updated = unmatched = 0
    for row, key in keyed:
        game = None
        if key is not None:
            league = _league_for_ticker(row["event_ticker"])
            game = games_by_league[league.series_ticker].get(key)
        if game is None:
            unmatched += 1
            continue
        matched += 1
        stored_end = _as_aware_datetime(row["espn_end_ts"])
        # First-seen-completed: a stored end wins over the new candidate.
        effective_end = stored_end if stored_end is not None else _candidate_end(game, now)
        if row["espn_status"] == game.status and effective_end == stored_end:
            continue  # already current — no write, so a re-run is a noop
        conn.execute(
            "update kalshi_events set espn_status = %s, espn_end_ts = %s where id = %s",
            (game.status, effective_end, row["id"]),
        )
        updated += 1
    print(
        f"espn backfill: {matched} matched ({updated} updated), {unmatched} unmatched (left NULL)",
        file=sys.stderr,
    )
    return {"matched": matched, "updated": updated, "unmatched": unmatched}


def main() -> None:
    """Operator entry point: connect with the env config, backfill, commit."""
    config = persistence.load_db_config()
    conn = persistence.connect(config)
    try:
        backfill_espn_status(conn, datetime.now(UTC))
        conn.commit()
    finally:
        conn.close()


if __name__ == "__main__":
    main()
