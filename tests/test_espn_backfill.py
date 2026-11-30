"""Behavior tests for the ESPN status/end-time backfill (espn_backfill).

No live database and no network: rows live in the shared in-memory
``FakeConn`` (imported from test_persistence, the established convention) and
the per-date ESPN scoreboard worker is stubbed at the module seam. Row state
and executed statements are asserted directly, so the first-seen-completed
rule and the idempotent re-run are verified on real behavior.
"""

from datetime import UTC, datetime

import pytest
from test_persistence import FakeConn, _event_record

from kalshi_testing import espn_backfill, persistence
from kalshi_testing.nba_scanner import NBA

# Fixed run time: the 48h window starts 2026-11-23 12:00 UTC.
NOW = datetime(2026, 11, 25, 12, 0, tzinfo=UTC)
SEEDED_AT = datetime(2026, 11, 24, 20, 0, tzinfo=UTC)


def _stub_scoreboards(monkeypatch: pytest.MonkeyPatch, pages: dict) -> None:
    """Serve per-(url, date) scoreboard pages; an unstubbed date is an empty
    scoreboard. Records nothing — the assertions are on row state."""

    def fake_fetch(date_str: str, scoreboard_url: str) -> dict:
        return pages.get((scoreboard_url, date_str), {"events": []})

    monkeypatch.setattr(espn_backfill, "_fetch_espn_scoreboard", fake_fetch)


def _page(games: list) -> dict:
    """One ESPN scoreboard entry per (away, home, iso_start, status_name,
    completed, end_ts-or-None) tuple, in the real scoreboard shape."""
    events = []
    for away, home, start, status_name, completed, end_ts in games:
        status_type = {"name": status_name, "completed": completed}
        if end_ts is not None:
            status_type["endTime"] = end_ts
        events.append(
            {
                "date": start,
                "status": {"type": status_type},
                "competitions": [
                    {
                        "competitors": [
                            {"homeAway": "away", "team": {"abbreviation": away}},
                            {"homeAway": "home", "team": {"abbreviation": home}},
                        ]
                    }
                ],
            }
        )
    return {"events": events}


def _seed(conn: FakeConn, **overrides) -> None:
    """Persist one event row inside the backfill window."""
    conn.created_at = SEEDED_AT
    persistence.upsert_event(conn, _event_record(**overrides))


# The seeded event starts 2026-11-25T02:00:00Z = 21:00 ET on Nov 24, so its
# ESPN scoreboard date is 20261124.
_FINAL_PAGE = {
    (NBA.espn_scoreboard_url, "20261124"): _page(
        [("BOS", "MIA", "2026-11-25T02:00:00Z", "STATUS_FINAL", True, None)]
    )
}


def test_backfill_updates_status_and_sets_end_on_completion(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC: a matched completed game gets its status and — with no explicit
    ESPN end — the run's timestamp as its end time; the run reports counts."""
    conn = FakeConn()
    _seed(conn)
    _stub_scoreboards(monkeypatch, _FINAL_PAGE)
    counts = espn_backfill.backfill_espn_status(conn, NOW)
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_status"] == "STATUS_FINAL"
    assert row["espn_end_ts"] == NOW  # first-seen-completed fallback
    assert counts == {"matched": 1, "updated": 1, "unmatched": 0}
    err = capsys.readouterr().err
    assert "1 matched" in err
    assert "1 updated" in err
    assert "0 unmatched" in err


def test_backfill_stores_the_explicit_espn_end_when_present(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: an explicit ESPN end timestamp wins over the run-time fallback."""
    conn = FakeConn()
    _seed(conn)
    game = ("BOS", "MIA", "2026-11-25T02:00:00Z", "STATUS_FINAL", True, "2026-11-25T04:07:00Z")
    _stub_scoreboards(
        monkeypatch,
        {(NBA.espn_scoreboard_url, "20261124"): _page([game])},
    )
    espn_backfill.backfill_espn_status(conn, NOW)
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_end_ts"] == datetime(2026, 11, 25, 4, 7, tzinfo=UTC)


def test_backfill_keeps_null_end_for_a_game_in_progress(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a matched but not-yet-completed event gets its status refreshed
    and keeps a NULL end time (no sentinel)."""
    conn = FakeConn()
    _seed(conn, espn_status="STATUS_SCHEDULED")
    _stub_scoreboards(
        monkeypatch,
        {
            (NBA.espn_scoreboard_url, "20261124"): _page(
                [("BOS", "MIA", "2026-11-25T02:00:00Z", "STATUS_IN_PROGRESS", False, None)]
            )
        },
    )
    counts = espn_backfill.backfill_espn_status(conn, NOW)
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_status"] == "STATUS_IN_PROGRESS"
    assert row["espn_end_ts"] is None
    assert counts == {"matched": 1, "updated": 1, "unmatched": 0}


def test_backfill_leaves_unmatched_rows_null_and_reports_them(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC: rows with no ESPN match stay NULL and the unmatched count is
    reported — covering no-game-on-the-scoreboard, a missing scheduled start
    (nothing to key the date on), and a non-NBA/NFL ticker prefix."""
    conn = FakeConn()
    _seed(conn)  # KXNBAGAME-26NOV24BOSMIA — no BOS/MIA game on the stubbed board
    _seed(conn, event_ticker="KXNBAGAME-26NOV24NYKCHI", espn_start_ts=None)  # no date to match on
    _seed(conn, event_ticker="KXMLBGAME-26NOV24NYYBOS")  # no league prefix
    _stub_scoreboards(monkeypatch, {(NBA.espn_scoreboard_url, "20261124"): _page([])})
    counts = espn_backfill.backfill_espn_status(conn, NOW)
    assert counts == {"matched": 0, "updated": 0, "unmatched": 3}
    for row in conn.events.values():
        assert row["espn_status"] is None
        assert row["espn_end_ts"] is None
    assert "3 unmatched" in capsys.readouterr().err


def test_backfill_second_run_changes_nothing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC (idempotent): a re-run refreshes nothing — the first-seen end is
    preserved, no UPDATE is issued, and the run reports zero updates."""
    conn = FakeConn()
    _seed(conn)
    _stub_scoreboards(monkeypatch, _FINAL_PAGE)
    espn_backfill.backfill_espn_status(conn, NOW)
    first_end = conn.events["KXNBAGAME-26NOV24BOSMIA"]["espn_end_ts"]
    conn.statements.clear()
    counts = espn_backfill.backfill_espn_status(conn, NOW.replace(hour=18))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_end_ts"] == first_end  # never overwritten
    assert counts == {"matched": 1, "updated": 0, "unmatched": 0}
    assert conn.writes("kalshi_events") == []
    assert "0 updated" in capsys.readouterr().err
