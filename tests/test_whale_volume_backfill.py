"""Behavior tests for the whale-volume backfill (whale_volume_backfill, HIP-75).

No live database: rows live in the shared in-memory ``FakeConn`` (imported
from test_persistence, the established convention), so the recomputed totals,
the zeroing of trade-less events, and the unmatched-row accounting are
asserted on real row state.
"""

from decimal import Decimal

import pytest
from test_persistence import FakeConn, _event_record

from kalshi_testing import persistence, whale_volume_backfill
from kalshi_testing.nba_scanner import MarketRecord

NBA_EVENT = "KXNBAGAME-26NOV24BOSMIA"  # away BOS, home MIA
NBA_HOME_MARKET = "KXNBAGAME-26NOV24BOSMIA-MIA"  # YES code MIA = home
NFL_EVENT = "KXNFLGAME-26NOV30CARTB"  # away CAR, home TB
NFL_AWAY_MARKET = "KXNFLGAME-26NOV30CARTB-CAR"  # YES code CAR = away


def _seed_event(conn: FakeConn, event_ticker: str, market_ticker: str) -> int:
    """Persist one event and one of its markets; return the event id."""
    event_id = persistence.upsert_event(conn, _event_record(event_ticker=event_ticker))
    persistence.upsert_market(conn, event_id, MarketRecord(market_ticker, "t", None))
    return event_id


def _trade(conn: FakeConn, market_ticker: str, side: str, count_fp: str, price: str) -> None:
    """Persist one whale trade through the live insert path."""
    trade = {
        "market_ticker": market_ticker,
        "taker_outcome_side": side,
        "taker_book_side": "yes",
        "count_fp": count_fp,
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }
    persistence.insert_whale_trade(conn, trade, Decimal(price))


def _orphan_trade(conn: FakeConn, market_ticker: str) -> None:
    """Append a whale_trades row whose kalshi_market_id resolves to nothing."""
    conn.whale_trades.append(
        {
            "market_ticker": market_ticker,
            "kalshi_market_id": 9999,
            "taker_outcome_side": "yes",
            "taker_book_side": "yes",
            "count_fp": Decimal("100"),
            "price_dollars": Decimal("0.50"),
            "is_block_trade": False,
            "ts_ms": 1732492800000,
        }
    )


def test_backfill_recomputes_totals_across_leagues_and_no_flip_directions(
    capsys: pytest.CaptureFixture,
) -> None:
    """AC: stored totals match a fresh recomputation under the live
    normalization — taker YES on home -> home, taker NO on home -> away at
    the raw price, taker NO on away -> home at the raw price — and a re-run
    changes nothing (idempotent)."""
    conn = FakeConn()
    _seed_event(conn, NBA_EVENT, NBA_HOME_MARKET)
    _seed_event(conn, NFL_EVENT, NFL_AWAY_MARKET)
    _trade(conn, NBA_HOME_MARKET, "no", "3000", "0.37")  # NO on home -> away
    _trade(conn, NBA_HOME_MARKET, "yes", "1000", "0.60")  # YES on home -> home
    _trade(conn, NFL_AWAY_MARKET, "no", "2000", "0.40")  # NO on away -> home
    # Simulate pre-HIP-75 rows: stored totals never backfilled.
    for row in conn.events.values():
        row["whale_home_volume"] = Decimal(0)
        row["whale_away_volume"] = Decimal(0)
    counts = whale_volume_backfill.backfill_whale_volumes(conn)
    nba = conn.events[NBA_EVENT]
    assert nba["whale_home_volume"] == Decimal("600.00")  # 1000 x $0.60
    assert nba["whale_away_volume"] == Decimal("1110.00")  # 3000 x $0.37 raw, never $0.63
    nfl = conn.events[NFL_EVENT]
    assert nfl["whale_home_volume"] == Decimal("800.00")  # 2000 x $0.40 raw, never $0.60
    assert nfl["whale_away_volume"] == Decimal(0)
    assert counts == {"matched": 3, "unmatched": 0, "events": 2}
    assert "3 matched" in capsys.readouterr().err
    again = whale_volume_backfill.backfill_whale_volumes(conn)
    assert again == counts
    assert conn.events[NBA_EVENT]["whale_home_volume"] == Decimal("600.00")


def test_backfill_corrects_a_drifted_stored_total(capsys: pytest.CaptureFixture) -> None:
    """AC: a stored value that drifted from the trades is overwritten by the
    fresh recomputation, not incremented on top of."""
    conn = FakeConn()
    _seed_event(conn, NBA_EVENT, NBA_HOME_MARKET)
    _trade(conn, NBA_HOME_MARKET, "yes", "1000", "0.60")
    conn.events[NBA_EVENT]["whale_home_volume"] = Decimal("999999")
    whale_volume_backfill.backfill_whale_volumes(conn)
    assert conn.events[NBA_EVENT]["whale_home_volume"] == Decimal("600.00")


def test_backfill_rounds_recomputed_totals_to_2dp(capsys: pytest.CaptureFixture) -> None:
    """AC (HIP-77): the backfill stores the same 2dp half-up totals as the
    live write path — 3000.5 x $0.89 = 2670.445 is stored as 2670.45."""
    conn = FakeConn()
    _seed_event(conn, NBA_EVENT, NBA_HOME_MARKET)
    _trade(conn, NBA_HOME_MARKET, "yes", "3000.5", "0.89")
    # Simulate a pre-HIP-77 row: a stored total with more than 2 decimals.
    conn.events[NBA_EVENT]["whale_home_volume"] = Decimal("2670.445")
    whale_volume_backfill.backfill_whale_volumes(conn)
    assert conn.events[NBA_EVENT]["whale_home_volume"] == Decimal("2670.45")
    assert conn.events[NBA_EVENT]["whale_away_volume"] == Decimal(0)


def test_backfill_zeroes_events_with_no_trades(capsys: pytest.CaptureFixture) -> None:
    """AC: an event with no whale trades is rewritten to 0/0, not left at a
    stale value."""
    conn = FakeConn()
    _seed_event(conn, NBA_EVENT, NBA_HOME_MARKET)
    conn.events[NBA_EVENT]["whale_home_volume"] = Decimal("999")
    conn.events[NBA_EVENT]["whale_away_volume"] = Decimal("5")
    counts = whale_volume_backfill.backfill_whale_volumes(conn)
    row = conn.events[NBA_EVENT]
    assert row["whale_home_volume"] == Decimal(0)
    assert row["whale_away_volume"] == Decimal(0)
    assert counts == {"matched": 0, "unmatched": 0, "events": 1}


def test_backfill_counts_and_lists_unmatched_trades(capsys: pytest.CaptureFixture) -> None:
    """AC: trades that cannot be matched to a kalshi_events event — an
    orphaned kalshi_market_id and a ticker that fails normalization — are
    counted and listed by market ticker, never silently skipped."""
    conn = FakeConn()
    _seed_event(conn, NBA_EVENT, "MKT-AAA")  # market exists, ticker never normalizes
    _trade(conn, "MKT-AAA", "yes", "3000", "0.89")  # row persists; live path warns too
    _orphan_trade(conn, "KXNBAGAME-26NOV24BOSMIA-BOS")  # no market row at all
    capsys.readouterr()  # drop the live-path aggregate warning
    counts = whale_volume_backfill.backfill_whale_volumes(conn)
    assert counts == {"matched": 0, "unmatched": 2, "events": 1}
    err = capsys.readouterr().err
    assert "MKT-AAA" in err
    assert "KXNBAGAME-26NOV24BOSMIA-BOS" in err
    assert "2 unmatched" in err
    # Unmatched trades contribute nothing to any event's totals.
    row = conn.events[NBA_EVENT]
    assert row["whale_home_volume"] == Decimal(0)
    assert row["whale_away_volume"] == Decimal(0)


def test_main_exits_nonzero_when_unmatched_trades_remain(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC (fail visibly): unmatched rows drive a non-zero exit — but the
    matched work is still committed, not rolled back."""
    conn = FakeConn()
    _orphan_trade(conn, "KXNBAGAME-26NOV24BOSMIA-BOS")
    monkeypatch.setenv("SUPABASE_DB_URI", "postgresql://db.example.test:5432/postgres")
    monkeypatch.setenv("SUPABASE_DB_PW", "pw")
    monkeypatch.setattr(persistence, "connect", lambda config: conn)
    with pytest.raises(SystemExit) as excinfo:
        whale_volume_backfill.main()
    assert excinfo.value.code != 0
    assert conn.commits == 1
    assert "1 unmatched" in capsys.readouterr().err
