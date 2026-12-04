"""Behavior tests for Supabase persistence (kalshi_testing.persistence).

No live database: connections are an in-memory ``FakeConn`` implementing
exactly the SQL statements the module issues, so re-ingest semantics
(insert / update / untouched-noop) are asserted on real row state and on
which statements were executed. The live psycopg seam (``connect``) is
covered by the server tests via monkeypatch.
"""

import json
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal

import pytest

from kalshi_testing import persistence
from kalshi_testing.nba_scanner import EventRecord, MarketRecord
from kalshi_testing.persistence import (
    MissingSupabaseCredentialError,
    is_whale,
    load_db_config,
    normalize_whale_trade,
    plan_upsert,
    side_price_dollars,
)

DB_ENV = {"SUPABASE_DB_URI": "postgresql://db.example.test:5432/postgres", "SUPABASE_DB_PW": "pw"}


def _round2(value: Decimal) -> Decimal:
    """Emulate Postgres ``round(numeric, 2)`` — half-away-from-zero, i.e.
    half-up for these non-negative totals (HIP-77)."""
    return value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


class FakeConn:
    """In-memory stand-in for the psycopg connection, covering exactly the
    SQL persistence.py issues. Records every statement so tests can assert
    that an unchanged re-ingest executes no UPDATE at all."""

    def __init__(self) -> None:
        self.events: dict[str, dict] = {}  # event_ticker -> row
        self.markets: dict[str, dict] = {}  # market_ticker -> row
        self.whale_trades: list[dict] = []
        self.broadcasts: list[dict] = []  # decoded realtime.send jsonb payloads
        self.statements: list[str] = []
        self.commits = 0
        self._next_id = 1
        self._result: tuple | list | None = None
        # Stamped on inserted kalshi_events rows (the DB default now() in
        # production); backfill-selection tests set it per seed.
        self.created_at = datetime(2026, 11, 30, tzinfo=UTC)

    def execute(self, sql: str, params: tuple = ()) -> "FakeConn":
        self.statements.append(sql)
        self._result = None
        if sql.startswith("select id, event_ticker, espn_start_ts"):
            # Backfill row selection: every row created at/after the cutoff.
            cutoff = params[0]
            self._result = [
                (
                    row["id"],
                    row["event_ticker"],
                    row["espn_start_ts"],
                    row["away_team"],
                    row["home_team"],
                    row["espn_status"],
                    row["espn_end_ts"],
                )
                for row in self.events.values()
                if row["created_at"] >= cutoff
            ]
        elif sql.startswith("select id, event_ticker, title"):
            row = self.events.get(params[0])
            if row is not None:
                self._result = (
                    row["id"],
                    row["event_ticker"],
                    row["title"],
                    row["url"],
                    row["espn_start_ts"],
                    row["away_team"],
                    row["home_team"],
                    row["espn_status"],
                    row["espn_end_ts"],
                    row["espn_period"],
                    row["espn_time_remaining"],
                    row["espn_home_score"],
                    row["espn_away_score"],
                    row["league"],
                    row["event_date"],
                    row["company_ticker"],
                )
        elif sql.startswith("insert into kalshi_events"):
            (
                ticker,
                title,
                url,
                espn_start,
                away,
                home,
                espn_status,
                espn_end,
                espn_period,
                espn_time_remaining,
                espn_home_score,
                espn_away_score,
                league,
                event_date,
                company_ticker,
            ) = params
            self.events[ticker] = {
                "id": self._next_id,
                "event_ticker": ticker,
                "title": title,
                "url": url,
                "espn_start_ts": espn_start,
                "away_team": away,
                "home_team": home,
                "espn_status": espn_status,
                "espn_end_ts": espn_end,
                "espn_period": espn_period,
                "espn_time_remaining": espn_time_remaining,
                "espn_home_score": espn_home_score,
                "espn_away_score": espn_away_score,
                "league": league,
                "event_date": event_date,
                "company_ticker": company_ticker,
                # DB default 0 until a whale trade or the backfill writes them.
                "whale_home_volume": Decimal(0),
                "whale_away_volume": Decimal(0),
                "created_at": self.created_at,
            }
            self._next_id += 1
            self._result = (self.events[ticker]["id"],)
        elif sql.startswith("update kalshi_events set whale_home_volume = round(%s, 2)"):
            # Backfill rewrite: both totals set from the recomputed sums,
            # rounded to 2dp by the statement itself (HIP-77).
            home, away, row_id = params
            row = next(r for r in self.events.values() if r["id"] == row_id)
            row.update(whale_home_volume=_round2(home), whale_away_volume=_round2(away))
        elif sql.startswith("update kalshi_events set whale_home_volume = round(whale_home_volume"):
            amount, row_id = params
            row = next(r for r in self.events.values() if r["id"] == row_id)
            row["whale_home_volume"] = _round2(row["whale_home_volume"] + amount)
        elif sql.startswith("update kalshi_events set whale_away_volume = round(whale_away_volume"):
            amount, row_id = params
            row = next(r for r in self.events.values() if r["id"] == row_id)
            row["whale_away_volume"] = _round2(row["whale_away_volume"] + amount)
        elif sql.startswith("update kalshi_events set espn_status"):
            espn_status, espn_end, row_id = params
            row = next(r for r in self.events.values() if r["id"] == row_id)
            row.update(espn_status=espn_status, espn_end_ts=espn_end)
        elif sql.startswith("update kalshi_events set espn_period"):
            period, clock, home_score, away_score, espn_status, espn_end, ticker = params
            row = self.events[ticker]
            if row["espn_end_ts"] is None:  # the WHERE ... and espn_end_ts is null guard
                row.update(
                    espn_period=period,
                    espn_time_remaining=clock,
                    espn_home_score=home_score,
                    espn_away_score=away_score,
                    espn_status=espn_status,
                    espn_end_ts=espn_end,
                )
        elif sql.startswith("update kalshi_events"):
            (
                title,
                url,
                espn_start,
                away,
                home,
                espn_status,
                espn_end,
                espn_period,
                espn_time_remaining,
                espn_home_score,
                espn_away_score,
                league,
                event_date,
                company_ticker,
                ticker,
            ) = params
            self.events[ticker].update(
                title=title,
                url=url,
                espn_start_ts=espn_start,
                away_team=away,
                home_team=home,
                espn_status=espn_status,
                espn_end_ts=espn_end,
                espn_period=espn_period,
                espn_time_remaining=espn_time_remaining,
                espn_home_score=espn_home_score,
                espn_away_score=espn_away_score,
                league=league,
                event_date=event_date,
                company_ticker=company_ticker,
            )
        elif sql.startswith("select id, event_id, market_ticker"):
            row = self.markets.get(params[0])
            if row is not None:
                self._result = (
                    row["id"],
                    row["event_id"],
                    row["market_ticker"],
                    row["title"],
                    row["close_time"],
                )
        elif sql.startswith("select id, event_id from kalshi_markets"):
            row = self.markets.get(params[0])
            if row is not None:
                self._result = (row["id"], row.get("event_id"))
        elif sql.startswith("select id from kalshi_events"):
            # Backfill: every event id, so trade-less events get zeroed too.
            self._result = [(row["id"],) for row in self.events.values()]
        elif sql.startswith("select t.market_ticker"):
            # Backfill: all whale trades left-joined to their market's event.
            markets_by_id = {m["id"]: m for m in self.markets.values()}
            self._result = [
                (
                    trade["market_ticker"],
                    trade["taker_outcome_side"],
                    trade["count_fp"],
                    trade["price_dollars"],
                    trade["is_block_trade"],
                    trade["ts_ms"],
                    markets_by_id.get(trade["kalshi_market_id"], {}).get("event_id"),
                )
                for trade in self.whale_trades
            ]
        elif sql.startswith("select event_ticker from kalshi_events"):
            # Live-poll eligibility: started (non-null start at/before the
            # cutoff) and not yet final (null end time).
            cutoff = params[0]
            self._result = [
                (row["event_ticker"],)
                for row in self.events.values()
                if row["espn_start_ts"] is not None
                and row["espn_start_ts"] <= cutoff
                and row["espn_end_ts"] is None
            ]
        elif sql.startswith("select m.market_ticker"):
            cutoff = params[0]
            events_by_id = {row["id"]: row for row in self.events.values()}
            self._result = [
                (market["market_ticker"],)
                for market in self.markets.values()
                if market["winning_side"] is None
                and events_by_id[market["event_id"]]["espn_start_ts"] is not None
                and events_by_id[market["event_id"]]["espn_start_ts"] <= cutoff
            ]
        elif sql.startswith("insert into kalshi_markets"):
            event_id, ticker, title, close_time = params
            self.markets[ticker] = {
                "id": self._next_id,
                "event_id": event_id,
                "market_ticker": ticker,
                "title": title,
                "close_time": close_time,
                "winning_side": None,
            }
            self._next_id += 1
        elif sql.startswith("update kalshi_markets set winning_side"):
            side, ticker = params
            self.markets[ticker]["winning_side"] = side
        elif sql.startswith("update kalshi_markets"):
            event_id, title, close_time, ticker = params
            self.markets[ticker].update(event_id=event_id, title=title, close_time=close_time)
        elif sql.startswith("insert into whale_trades"):
            keys = (
                "market_ticker",
                "kalshi_market_id",
                "taker_outcome_side",
                "taker_book_side",
                "count_fp",
                "price_dollars",
                "is_block_trade",
                "ts_ms",
            )
            self.whale_trades.append(dict(zip(keys, params, strict=True)))
            self._result = (self._next_id,)
            self._next_id += 1
        elif sql.startswith("select realtime.send"):
            self.broadcasts.append(json.loads(params[0]))
        else:  # an unexpected statement is a test bug, never silently ignored
            raise AssertionError(f"FakeConn received unexpected SQL: {sql}")
        return self

    def fetchone(self) -> tuple | None:
        return self._result

    def fetchall(self) -> list:
        return self._result if self._result is not None else []

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        pass

    def close(self) -> None:
        pass

    def writes(self, table: str) -> list[str]:
        """INSERT/UPDATE statements issued against ``table``."""
        return [s for s in self.statements if s.startswith(("insert", "update")) and table in s]


def _event_record(**overrides) -> EventRecord:
    fields = {
        "event_ticker": "KXNBAGAME-26NOV24BOSMIA",
        "title": "Boston Celtics at Miami Heat",
        "url": "https://kalshi.com/markets/kxnbagame/kxnbagame-26nov24bosmia",
        "espn_start_ts": "2026-11-25T02:00:00+00:00",
        "away_team": "BOS",
        "home_team": "MIA",
        "markets": (MarketRecord("M-ML", "Will the Celtics win", "2026-11-25T02:00:00Z"),),
    }
    fields.update(overrides)
    return EventRecord(**fields)


# --- load_db_config: missing credentials fail visibly at startup ---


@pytest.mark.parametrize("value", [None, "", "   "])
def test_missing_or_blank_db_uri_raises_naming_variable(value: str | None) -> None:
    env = dict(DB_ENV)
    if value is None:
        env.pop("SUPABASE_DB_URI")
    else:
        env["SUPABASE_DB_URI"] = value
    with pytest.raises(MissingSupabaseCredentialError, match="SUPABASE_DB_URI"):
        load_db_config(env)


@pytest.mark.parametrize("value", [None, "", "   "])
def test_missing_or_blank_db_password_raises_naming_variable(value: str | None) -> None:
    env = dict(DB_ENV)
    if value is None:
        env.pop("SUPABASE_DB_PW")
    else:
        env["SUPABASE_DB_PW"] = value
    with pytest.raises(MissingSupabaseCredentialError, match="SUPABASE_DB_PW"):
        load_db_config(env)


def test_load_db_config_returns_the_configured_values() -> None:
    config = load_db_config(DB_ENV)
    assert config.uri == DB_ENV["SUPABASE_DB_URI"]
    assert config.password == DB_ENV["SUPABASE_DB_PW"]


def test_db_config_repr_never_leaks_the_password() -> None:
    config = load_db_config(DB_ENV)
    assert DB_ENV["SUPABASE_DB_PW"] not in repr(config)


# --- _uri_sets_sslmode: only a real sslmode parameter suppresses the forced require ---


@pytest.mark.parametrize(
    "uri",
    [
        "postgresql://db.example.test:5432/postgres?sslmode=verify-full",
        "postgresql://db.example.test/postgres?application_name=x&sslmode=disable",
        "host=db.example.test dbname=postgres sslmode=require",
    ],
)
def test_uri_with_explicit_sslmode_is_detected(uri: str) -> None:
    assert persistence._uri_sets_sslmode(uri) is True


@pytest.mark.parametrize(
    "uri",
    [
        "postgresql://db.example.test:5432/postgres",
        # 'sslmode=' inside an unrelated query VALUE must not count.
        "postgresql://db.example.test/postgres?application_name=sslmode%3Ddisable",
        "postgresql://db.example.test/postgres?options=-c%20sslmode%3Ddisable",
        # A keyword that merely contains the text must not count either.
        "host=db.example.test xsslmode=disable",
    ],
)
def test_uri_without_sslmode_still_forces_require(uri: str) -> None:
    assert persistence._uri_sets_sslmode(uri) is False


# --- side_price_dollars: the stored price is the taker-side price ---


def test_yes_taker_price_is_the_yes_price() -> None:
    trade = {
        "taker_outcome_side": "yes",
        "yes_price_dollars": "0.62",
        "no_price_dollars": "0.38",
    }
    assert side_price_dollars(trade) == Decimal("0.62")


def test_no_taker_price_is_the_no_price() -> None:
    trade = {
        "taker_outcome_side": "no",
        "yes_price_dollars": "0.62",
        "no_price_dollars": "0.38",
    }
    assert side_price_dollars(trade) == Decimal("0.38")


@pytest.mark.parametrize("side", [None, "", "maybe", "YES"])
def test_unknown_taker_side_raises_instead_of_guessing(side: str | None) -> None:
    trade = {"yes_price_dollars": "0.62", "no_price_dollars": "0.38"}
    if side is not None:
        trade["taker_outcome_side"] = side
    with pytest.raises(ValueError, match="taker_outcome_side"):
        side_price_dollars(trade)


def test_missing_side_price_raises() -> None:
    with pytest.raises(ValueError, match="yes_price_dollars"):
        side_price_dollars({"taker_outcome_side": "yes"})


def test_malformed_side_price_raises() -> None:
    trade = {"taker_outcome_side": "no", "no_price_dollars": "not-a-price"}
    with pytest.raises(ValueError, match="no_price_dollars"):
        side_price_dollars(trade)


# --- is_whale: strictly above $2499, priced below $0.90 ---


@pytest.mark.parametrize(
    ("count_fp", "price", "expected"),
    [
        ("4998", Decimal("0.50"), False),  # exactly $2499 is NOT a whale
        ("5000", Decimal("0.50"), True),  # $2500, one dollar over
        ("0", Decimal("0.50"), False),
    ],
)
def test_whale_boundary_is_strictly_above_2499(
    count_fp: str, price: Decimal, expected: bool
) -> None:
    assert is_whale(count_fp, price) is expected


@pytest.mark.parametrize(
    ("count_fp", "price", "expected"),
    [
        ("3000", Decimal("0.89"), True),  # $2670, just below the cutoff: whale
        ("3000", Decimal("0.90"), False),  # exactly $0.90: excluded
        ("3000", Decimal("0.95"), False),  # above the cutoff: excluded
        ("1", Decimal("2499.01"), False),  # huge notional, but price alone disqualifies
    ],
)
def test_whale_price_at_or_above_090_is_never_a_whale(
    count_fp: str, price: Decimal, expected: bool
) -> None:
    assert is_whale(count_fp, price) is expected


def test_malformed_count_raises() -> None:
    with pytest.raises(ValueError, match="count_fp"):
        is_whale("lots", Decimal("2.00"))


# --- plan_upsert ---


def test_plan_upsert_inserts_when_no_row_exists() -> None:
    assert plan_upsert(None, {"title": "x"}) == "insert"


def test_plan_upsert_noops_when_all_managed_fields_match() -> None:
    existing = {"id": 7, "title": "x", "away_team": "BOS", "created_at": "ignored"}
    assert plan_upsert(existing, {"title": "x", "away_team": "BOS"}) == "noop"


def test_plan_upsert_updates_when_any_managed_field_differs() -> None:
    existing = {"id": 7, "title": "old", "away_team": "BOS"}
    assert plan_upsert(existing, {"title": "new", "away_team": "BOS"}) == "update"


# --- upsert_event / upsert_market: idempotent re-ingest ---


def test_first_ingest_inserts_event_and_markets() -> None:
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record())
    persistence.upsert_market(conn, event_id, _event_record().markets[0])
    assert len(conn.events) == 1
    assert len(conn.markets) == 1
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["away_team"] == "BOS"
    assert row["home_team"] == "MIA"
    assert row["url"] == "https://kalshi.com/markets/kxnbagame/kxnbagame-26nov24bosmia"
    assert row["espn_start_ts"] == datetime(2026, 11, 25, 2, 0, tzinfo=UTC)
    market = conn.markets["M-ML"]
    assert market["event_id"] == event_id
    assert market["close_time"] == datetime(2026, 11, 25, 2, 0, tzinfo=UTC)


def test_reingesting_identical_event_and_market_leaves_rows_untouched() -> None:
    """AC: re-ingest with no changes -> no new row, no UPDATE issued (so the
    updated_at trigger never fires and the row is genuinely untouched)."""
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record())
    persistence.upsert_market(conn, event_id, _event_record().markets[0])
    conn.statements.clear()
    again_id = persistence.upsert_event(conn, _event_record())
    persistence.upsert_market(conn, again_id, _event_record().markets[0])
    assert again_id == event_id  # same row, stable id
    assert len(conn.events) == 1
    assert len(conn.markets) == 1
    assert conn.writes("kalshi_events") == []
    assert conn.writes("kalshi_markets") == []


def test_naive_timestamp_is_treated_as_utc_so_reingest_is_a_noop() -> None:
    """A timestamp without an offset parses to the same aware value a
    timestamptz column returns — the re-ingest comparison must not see a
    naive-vs-aware mismatch and UPDATE the row on every scan."""
    conn = FakeConn()
    naive = _event_record(espn_start_ts="2026-11-25T02:00:00")
    persistence.upsert_event(conn, naive)
    assert conn.events["KXNBAGAME-26NOV24BOSMIA"]["espn_start_ts"] == datetime(
        2026, 11, 25, 2, 0, tzinfo=UTC
    )
    conn.statements.clear()
    persistence.upsert_event(conn, naive)
    assert conn.writes("kalshi_events") == []  # noop, not a spurious update


def test_changed_event_field_updates_the_existing_row_in_place() -> None:
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record())
    changed = _event_record(espn_start_ts="2026-11-25T03:30:00+00:00")
    again_id = persistence.upsert_event(conn, changed)
    assert again_id == event_id  # updated in place, never a second row
    assert len(conn.events) == 1
    assert conn.events["KXNBAGAME-26NOV24BOSMIA"]["espn_start_ts"] == datetime(
        2026, 11, 25, 3, 30, tzinfo=UTC
    )
    assert len(conn.writes("kalshi_events")) == 2  # the insert + this update


def test_changed_market_field_updates_the_existing_row_in_place() -> None:
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record())
    persistence.upsert_market(conn, event_id, MarketRecord("M-ML", "Old title", None))
    persistence.upsert_market(conn, event_id, MarketRecord("M-ML", "New title", None))
    assert len(conn.markets) == 1
    assert conn.markets["M-ML"]["title"] == "New title"


def test_nullable_timestamps_round_trip_as_none() -> None:
    conn = FakeConn()
    record = _event_record(espn_start_ts=None)
    event_id = persistence.upsert_event(conn, record)
    persistence.upsert_market(conn, event_id, MarketRecord("M-ML", "t", None))
    assert conn.events[record.event_ticker]["espn_start_ts"] is None
    assert conn.markets["M-ML"]["close_time"] is None


def test_event_url_round_trips_through_insert_noop_and_update() -> None:
    """AC (HIP-34): the url column is managed like every other event field —
    inserted with the row, untouched (no UPDATE issued) on an identical
    re-ingest, and updated in place when it changes."""
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record())
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["url"] == "https://kalshi.com/markets/kxnbagame/kxnbagame-26nov24bosmia"
    conn.statements.clear()
    persistence.upsert_event(conn, _event_record())  # identical: noop
    assert conn.writes("kalshi_events") == []
    again_id = persistence.upsert_event(
        conn, _event_record(url="https://kalshi.com/markets/kxnbagame/changed")
    )
    assert again_id == event_id  # updated in place, never a second row
    assert len(conn.events) == 1
    assert conn.events["KXNBAGAME-26NOV24BOSMIA"]["url"] == (
        "https://kalshi.com/markets/kxnbagame/changed"
    )
    assert len(conn.writes("kalshi_events")) == 1  # exactly this update


def test_event_without_a_start_time_gains_it_on_a_later_scan() -> None:
    """AC (HIP-34): an event persisted without an ESPN start time is UPDATED
    in place once a later scan supplies the match — upsert semantics, never
    skip-on-existing and never a second row."""
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record(espn_start_ts=None))
    assert conn.events["KXNBAGAME-26NOV24BOSMIA"]["espn_start_ts"] is None
    again_id = persistence.upsert_event(
        conn, _event_record(espn_start_ts="2026-11-25T02:00:00+00:00")
    )
    assert again_id == event_id  # updated in place on the same row
    assert len(conn.events) == 1
    assert conn.events["KXNBAGAME-26NOV24BOSMIA"]["espn_start_ts"] == datetime(
        2026, 11, 25, 2, 0, tzinfo=UTC
    )
    assert len(conn.writes("kalshi_events")) == 2  # the insert + this update


# --- espn_status / espn_end_ts (HIP-55) ---


def test_espn_status_is_written_on_insert_and_updated_on_change() -> None:
    """AC: every scan rewrites the stored status to ESPN's current value."""
    conn = FakeConn()
    persistence.upsert_event(conn, _event_record(espn_status="STATUS_SCHEDULED"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_status"] == "STATUS_SCHEDULED"
    persistence.upsert_event(conn, _event_record(espn_status="STATUS_IN_PROGRESS"))
    assert row["espn_status"] == "STATUS_IN_PROGRESS"
    assert len(conn.writes("kalshi_events")) == 2  # the insert + this update


def test_end_time_is_set_when_the_completion_candidate_arrives() -> None:
    """AC: an in-progress event has a NULL end; once the scan reports it
    completed (a candidate end arrives), the end is stored."""
    conn = FakeConn()
    persistence.upsert_event(
        conn, _event_record(espn_status="STATUS_IN_PROGRESS", espn_end_ts=None)
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_end_ts"] is None  # not yet completed: NULL, no sentinel
    persistence.upsert_event(
        conn, _event_record(espn_status="STATUS_FINAL", espn_end_ts="2026-11-25T04:05:00+00:00")
    )
    assert row["espn_status"] == "STATUS_FINAL"
    assert row["espn_end_ts"] == datetime(2026, 11, 25, 4, 5, tzinfo=UTC)


def test_first_seen_end_time_is_never_overwritten_by_a_later_scan() -> None:
    """AC (first-seen-completed): once an end time is stored, a later scan's
    different candidate leaves it untouched — and when nothing else changed,
    no UPDATE is issued at all (updated_at stays put)."""
    conn = FakeConn()
    persistence.upsert_event(
        conn, _event_record(espn_status="STATUS_FINAL", espn_end_ts="2026-11-25T04:05:00+00:00")
    )
    conn.statements.clear()
    again_id = persistence.upsert_event(
        conn, _event_record(espn_status="STATUS_FINAL", espn_end_ts="2026-11-25T09:30:00+00:00")
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert again_id == row["id"]
    assert row["espn_end_ts"] == datetime(2026, 11, 25, 4, 5, tzinfo=UTC)  # first seen kept
    assert conn.writes("kalshi_events") == []


def test_first_seen_rule_still_updates_a_changed_status() -> None:
    """The end time is pinned, but a status change on the same scan still
    writes (the stored end rides along unchanged)."""
    conn = FakeConn()
    persistence.upsert_event(
        conn, _event_record(espn_status="STATUS_FINAL", espn_end_ts="2026-11-25T04:05:00+00:00")
    )
    persistence.upsert_event(
        conn, _event_record(espn_status="STATUS_POSTPONED", espn_end_ts="2026-11-25T09:30:00+00:00")
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_status"] == "STATUS_POSTPONED"
    assert row["espn_end_ts"] == datetime(2026, 11, 25, 4, 5, tzinfo=UTC)


# --- live game state: espn_period / espn_time_remaining / scores (HIP-56) ---


def test_live_state_is_overwritten_by_each_scan_with_new_values() -> None:
    """AC (latest-state): a scan with changed live values overwrites the
    stored columns in place — no history rows."""
    conn = FakeConn()
    persistence.upsert_event(
        conn,
        _event_record(
            espn_status="STATUS_IN_PROGRESS",
            espn_period=2,
            espn_time_remaining="5:10",
            espn_home_score=58,
            espn_away_score=55,
        ),
    )
    persistence.upsert_event(
        conn,
        _event_record(
            espn_status="STATUS_IN_PROGRESS",
            espn_period=3,
            espn_time_remaining="7:42",
            espn_home_score=91,
            espn_away_score=88,
        ),
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_period"] == 3
    assert row["espn_time_remaining"] == "7:42"
    assert row["espn_home_score"] == 91
    assert row["espn_away_score"] == 88
    assert len(conn.writes("kalshi_events")) == 2  # the insert + this update


def test_live_state_freezes_once_the_game_is_final() -> None:
    """AC: once espn_end_ts is stored, later scans never change the live
    columns — the final period/clock/score stay frozen even when the
    incoming record carries different values."""
    conn = FakeConn()
    persistence.upsert_event(
        conn,
        _event_record(
            espn_status="STATUS_FINAL",
            espn_end_ts="2026-11-25T04:05:00+00:00",
            espn_period=4,
            espn_time_remaining="0:00",
            espn_home_score=102,
            espn_away_score=99,
        ),
    )
    persistence.upsert_event(
        conn,
        _event_record(
            espn_status="STATUS_FINAL",
            espn_end_ts="2026-11-25T04:05:00+00:00",
            espn_period=4,
            espn_time_remaining="0:00",
            espn_home_score=104,  # a later scan's differing value loses...
            espn_away_score=99,
        ),
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_home_score"] == 102  # ...to the stored frozen value
    assert row["espn_period"] == 4
    assert row["espn_time_remaining"] == "0:00"
    assert row["espn_away_score"] == 99


def test_final_event_rescanned_unchanged_issues_no_update() -> None:
    """A final event re-scanned with the same frozen values is a noop: no
    UPDATE statement, so updated_at never bumps after the game is over."""
    conn = FakeConn()
    record = _event_record(
        espn_status="STATUS_FINAL",
        espn_end_ts="2026-11-25T04:05:00+00:00",
        espn_period=4,
        espn_time_remaining="0:00",
        espn_home_score=102,
        espn_away_score=99,
    )
    persistence.upsert_event(conn, record)
    conn.statements.clear()
    persistence.upsert_event(conn, record)
    assert conn.writes("kalshi_events") == []


def test_scheduled_event_inserts_null_live_state() -> None:
    """AC: an event not yet started stores NULL live columns."""
    conn = FakeConn()
    persistence.upsert_event(conn, _event_record(espn_status="STATUS_SCHEDULED"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["espn_period"] is None
    assert row["espn_time_remaining"] is None
    assert row["espn_home_score"] is None
    assert row["espn_away_score"] is None


# --- live-state poll persistence: fetch_live_event_tickers / update_event_live_state (HIP-68) ---


def test_fetch_live_event_tickers_returns_started_and_not_final_events_only() -> None:
    """AC: the poll eligibility query returns exactly the events whose
    scheduled start has passed and whose game is not yet final — a future
    start, a NULL start (no ESPN match), and a final row are all excluded."""
    conn = FakeConn()
    now = datetime(2026, 11, 30, 23, 0, tzinfo=UTC)
    persistence.upsert_event(  # live: started, not final
        conn,
        _event_record(
            event_ticker="KXNBAGAME-26NOV30DENDET",
            espn_start_ts="2026-11-30T23:00:00+00:00",
            espn_status="STATUS_IN_PROGRESS",
        ),
    )
    persistence.upsert_event(  # future start
        conn,
        _event_record(
            event_ticker="KXNBAGAME-26NOV30BOSMIA",
            espn_start_ts="2026-12-01T00:30:00+00:00",
            espn_status="STATUS_SCHEDULED",
        ),
    )
    persistence.upsert_event(  # NULL start: never matched to an ESPN game
        conn, _event_record(event_ticker="KXNBAGAME-26NOV30LALGSW", espn_start_ts=None)
    )
    persistence.upsert_event(  # final: end time stored
        conn,
        _event_record(
            event_ticker="KXNBAGAME-26NOV29NYKCHI",
            espn_start_ts="2026-11-29T23:00:00+00:00",
            espn_status="STATUS_FINAL",
            espn_end_ts="2026-11-30T01:45:00+00:00",
        ),
    )
    assert persistence.fetch_live_event_tickers(conn, now) == ["KXNBAGAME-26NOV30DENDET"]


def test_update_event_live_state_writes_status_period_clock_and_scores() -> None:
    """AC: one poll writes the in-progress status, period, display clock,
    and both scores onto the event row, leaving the end time NULL."""
    conn = FakeConn()
    persistence.upsert_event(
        conn,
        _event_record(
            event_ticker="KXNBAGAME-26NOV30DENDET", espn_start_ts="2026-11-30T23:00:00+00:00"
        ),
    )
    persistence.update_event_live_state(
        conn,
        "KXNBAGAME-26NOV30DENDET",
        status="STATUS_IN_PROGRESS",
        end_ts=None,
        period=3,
        clock="7:42",
        home_score=91,
        away_score=88,
    )
    row = conn.events["KXNBAGAME-26NOV30DENDET"]
    assert row["espn_status"] == "STATUS_IN_PROGRESS"
    assert row["espn_period"] == 3
    assert row["espn_time_remaining"] == "7:42"
    assert row["espn_home_score"] == 91
    assert row["espn_away_score"] == 88
    assert row["espn_end_ts"] is None


def test_update_event_live_state_stores_the_end_time_on_completion() -> None:
    """AC: a completed game's poll persists STATUS_FINAL, the final scores,
    and a non-null end time."""
    conn = FakeConn()
    persistence.upsert_event(
        conn,
        _event_record(
            event_ticker="KXNBAGAME-26NOV30DENDET", espn_start_ts="2026-11-30T23:00:00+00:00"
        ),
    )
    persistence.update_event_live_state(
        conn,
        "KXNBAGAME-26NOV30DENDET",
        status="STATUS_FINAL",
        end_ts="2026-12-01T01:45:00+00:00",
        period=4,
        clock="0:00",
        home_score=102,
        away_score=99,
    )
    row = conn.events["KXNBAGAME-26NOV30DENDET"]
    assert row["espn_status"] == "STATUS_FINAL"
    assert row["espn_home_score"] == 102
    assert row["espn_away_score"] == 99
    assert row["espn_end_ts"] == datetime(2026, 12, 1, 1, 45, tzinfo=UTC)


def test_update_event_live_state_never_overwrites_a_final_row() -> None:
    """AC (freeze-on-final): the espn_end_ts-is-null guard makes a write
    against an already-final row a noop — a stale in-progress poll never
    clobbers the frozen final state."""
    conn = FakeConn()
    persistence.upsert_event(
        conn,
        _event_record(
            event_ticker="KXNBAGAME-26NOV30DENDET",
            espn_start_ts="2026-11-30T23:00:00+00:00",
            espn_status="STATUS_FINAL",
            espn_end_ts="2026-12-01T01:45:00+00:00",
            espn_period=4,
            espn_time_remaining="0:00",
            espn_home_score=102,
            espn_away_score=99,
        ),
    )
    persistence.update_event_live_state(
        conn,
        "KXNBAGAME-26NOV30DENDET",
        status="STATUS_IN_PROGRESS",  # a stale pass racing the final write loses
        end_ts=None,
        period=3,
        clock="1:10",
        home_score=98,
        away_score=99,
    )
    row = conn.events["KXNBAGAME-26NOV30DENDET"]
    assert row["espn_status"] == "STATUS_FINAL"
    assert row["espn_period"] == 4
    assert row["espn_time_remaining"] == "0:00"
    assert row["espn_home_score"] == 102
    assert row["espn_away_score"] == 99
    assert row["espn_end_ts"] == datetime(2026, 12, 1, 1, 45, tzinfo=UTC)


# --- league column (HIP-63) ---


@pytest.mark.parametrize(
    ("event_ticker", "expected"),
    [
        ("KXNBAGAME-26NOV24BOSMIA", "NBA"),
        ("KXNFLGAME-26NOV30CARTB", "NFL"),
        ("KXNCAAFGAME-26DEC05TEXUGA", "CFB"),
        ("KXMLBGAME-26NOV30NYYBOS", None),  # unknown series: NULL, never guessed
    ],
)
def test_league_is_written_on_insert(event_ticker: str, expected: str | None) -> None:
    """AC: every insert carries the classifier's league; an unmatched ticker
    stores NULL rather than a guessed value."""
    conn = FakeConn()
    persistence.upsert_event(conn, _event_record(event_ticker=event_ticker))
    assert conn.events[event_ticker]["league"] == expected


def test_pre_migration_row_with_null_league_is_updated_on_reingest() -> None:
    """AC (backstop to the SQL backfill): a stored row whose league is still
    NULL gets it written on the next re-ingest — an update, never a noop."""
    conn = FakeConn()
    event_id = persistence.upsert_event(conn, _event_record())
    conn.events["KXNBAGAME-26NOV24BOSMIA"]["league"] = None  # pre-migration row
    conn.statements.clear()
    again_id = persistence.upsert_event(conn, _event_record())
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert again_id == event_id
    assert row["league"] == "NBA"
    assert len(conn.writes("kalshi_events")) == 1  # exactly this update


def test_matching_league_keeps_reingest_a_noop() -> None:
    """A row whose stored league already matches is untouched: no UPDATE is
    issued, so updated_at never bumps."""
    conn = FakeConn()
    persistence.upsert_event(conn, _event_record())
    assert conn.events["KXNBAGAME-26NOV24BOSMIA"]["league"] == "NBA"
    conn.statements.clear()
    persistence.upsert_event(conn, _event_record())
    assert conn.writes("kalshi_events") == []


# --- backfill row selection (HIP-55) ---


def test_backfill_row_selection_is_bounded_by_the_48h_cutoff() -> None:
    """AC: the backfill selects rows created in the trailing 48h — a row
    created exactly at the cutoff is in, one second before it is out."""
    from kalshi_testing import espn_backfill

    conn = FakeConn()
    cutoff = datetime(2026, 11, 28, 12, 0, tzinfo=UTC)
    conn.created_at = cutoff  # exactly at the boundary -> selected
    persistence.upsert_event(conn, _event_record(event_ticker="KXNBAGAME-26NOV28BOSMIA"))
    conn.created_at = cutoff - timedelta(seconds=1)  # one second too old -> excluded
    persistence.upsert_event(conn, _event_record(event_ticker="KXNBAGAME-26NOV27NYKCHI"))
    rows = espn_backfill.fetch_events_for_espn_backfill(conn, cutoff)
    assert [row["event_ticker"] for row in rows] == ["KXNBAGAME-26NOV28BOSMIA"]
    (row,) = rows
    assert row["espn_start_ts"] == datetime(2026, 11, 25, 2, 0, tzinfo=UTC)
    assert (row["away_team"], row["home_team"]) == ("BOS", "MIA")
    assert row["espn_status"] is None
    assert row["espn_end_ts"] is None


# --- insert_whale_trade ---


def test_insert_whale_trade_stores_all_columns_with_side_matched_price() -> None:
    conn = FakeConn()
    conn.markets["MKT-AAA"] = {"id": 42}  # the kalshi_markets row this trade resolves to
    trade = {
        "market_ticker": "MKT-AAA",
        "taker_outcome_side": "no",
        "taker_book_side": "yes",
        "count_fp": "500",
        "no_price_dollars": "2.50",
        "is_block_trade": True,
        "ts_ms": 1732492800000,
    }
    persistence.insert_whale_trade(conn, trade, side_price_dollars(trade))
    assert conn.whale_trades == [
        {
            "market_ticker": "MKT-AAA",
            "kalshi_market_id": 42,  # resolved from kalshi_markets by ticker
            "taker_outcome_side": "no",
            "taker_book_side": "yes",
            "count_fp": Decimal("500"),
            "price_dollars": Decimal("2.50"),  # the NO price, not the yes price
            "is_block_trade": True,
            "ts_ms": 1732492800000,
        }
    ]


def test_insert_whale_trade_without_a_matching_market_is_skipped_with_a_warning(
    capsys: pytest.CaptureFixture,
) -> None:
    """HIP-46: a whale trade whose ticker has no kalshi_markets row is not
    inserted; the skip is logged to stderr and names the unmatched market."""
    conn = FakeConn()
    trade = {
        "market_ticker": "MKT-UNKNOWN",
        "taker_outcome_side": "yes",
        "taker_book_side": "yes",
        "count_fp": "500",
        "yes_price_dollars": "2.50",
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }
    persistence.insert_whale_trade(conn, trade, side_price_dollars(trade))
    assert conn.whale_trades == []
    assert "MKT-UNKNOWN" in capsys.readouterr().err


def test_insert_whale_trade_missing_field_raises_instead_of_partial_insert() -> None:
    conn = FakeConn()
    trade = {"market_ticker": "MKT-AAA", "taker_outcome_side": "yes"}
    with pytest.raises(KeyError):
        persistence.insert_whale_trade(conn, trade, Decimal("2.50"))
    assert conn.whale_trades == []


def test_insert_whale_trade_returns_the_new_row_id() -> None:
    """HIP-57: the insert returns the persisted row id so only persisted
    trades get broadcast, with a dedup-able id."""
    conn = FakeConn()
    conn.markets["MKT-AAA"] = {"id": 42}
    trade = {
        "market_ticker": "MKT-AAA",
        "taker_outcome_side": "yes",
        "taker_book_side": "yes",
        "count_fp": "500",
        "yes_price_dollars": "2.50",
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }
    row_id = persistence.insert_whale_trade(conn, trade, side_price_dollars(trade))
    assert isinstance(row_id, int)


def test_insert_whale_trade_without_a_matching_market_returns_none(
    capsys: pytest.CaptureFixture,
) -> None:
    """HIP-57: a skipped insert returns None so the caller never broadcasts
    a trade that was not persisted."""
    conn = FakeConn()
    trade = {
        "market_ticker": "MKT-UNKNOWN",
        "taker_outcome_side": "yes",
        "taker_book_side": "yes",
        "count_fp": "500",
        "yes_price_dollars": "2.50",
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }
    assert persistence.insert_whale_trade(conn, trade, side_price_dollars(trade)) is None
    assert "MKT-UNKNOWN" in capsys.readouterr().err


# --- insert_whale_trade: per-event whale volume aggregates (HIP-75) ---


def _seed_event_with_market(
    conn: FakeConn, market_ticker: str, event_ticker: str = "KXNBAGAME-26NOV24BOSMIA"
) -> int:
    """Persist one event (away BOS, home MIA) and one market under it."""
    event_id = persistence.upsert_event(conn, _event_record(event_ticker=event_ticker))
    persistence.upsert_market(conn, event_id, MarketRecord(market_ticker, "t", None))
    return event_id


def _aggregate_trade(market_ticker: str, side: str, count_fp: str = "3000") -> dict:
    return {
        "market_ticker": market_ticker,
        "taker_outcome_side": side,
        "taker_book_side": "yes",
        "count_fp": count_fp,
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }


def test_whale_yes_on_home_adds_notional_to_the_home_total() -> None:
    """AC: taker YES on the home market adds contracts x raw price to the
    home total; the away total stays 0."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-MIA")  # YES code MIA = home
    trade = _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-MIA", "yes")
    persistence.insert_whale_trade(conn, trade, Decimal("0.89"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_home_volume"] == Decimal("2670.00")  # 3000 x $0.89
    assert row["whale_away_volume"] == Decimal("0")


def test_whale_yes_on_away_adds_notional_to_the_away_total() -> None:
    """AC: taker YES on the away market adds contracts x raw price to the
    away total, rounded half-up to 2dp. The count is fractional so a float
    round-trip (which would give 2670.4449999999994... -> 2670.44) cannot
    pass."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-BOS")  # YES code BOS = away
    trade = _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-BOS", "yes", count_fp="3000.5")
    persistence.insert_whale_trade(conn, trade, Decimal("0.89"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_away_volume"] == Decimal("2670.45")  # 3000.5 x $0.89 = 2670.445 -> half-up
    assert row["whale_home_volume"] == Decimal("0")


def test_whale_no_on_home_adds_notional_to_the_away_total_at_the_raw_price() -> None:
    """AC: taker NO on the home market adds contracts x raw price to the AWAY
    total — the side flips, the price never does (no 1 - p complement)."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-MIA")  # YES code MIA = home
    trade = _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-MIA", "no")
    persistence.insert_whale_trade(conn, trade, Decimal("0.37"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_away_volume"] == Decimal("1110.00")  # 3000 x $0.37 raw, never $0.63
    assert row["whale_home_volume"] == Decimal("0")


def test_whale_no_on_away_adds_notional_to_the_home_total_at_the_raw_price() -> None:
    """AC: taker NO on the away market adds contracts x raw price to the HOME
    total — the second NO-flip direction, same raw-price rule."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-BOS")  # YES code BOS = away
    trade = _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-BOS", "no")
    persistence.insert_whale_trade(conn, trade, Decimal("0.37"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_home_volume"] == Decimal("1110.00")  # 3000 x $0.37 raw, never $0.63
    assert row["whale_away_volume"] == Decimal("0")


def test_whale_volume_running_total_rounds_half_up_to_2dp() -> None:
    """AC (HIP-77): the stored running total carries exactly 2 decimal
    places, rounded half-up — a running total of 123.456 is stored as
    123.46."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-MIA")
    persistence.insert_whale_trade(
        conn,
        _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-MIA", "yes", count_fp="100"),
        Decimal("1.00"),
    )
    persistence.insert_whale_trade(
        conn,
        _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-MIA", "yes", count_fp="23.456"),
        Decimal("1.00"),
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_home_volume"] == Decimal("123.46")  # 100 + 23.456 = 123.456 -> half-up
    assert row["whale_away_volume"] == Decimal("0")


def test_whale_volume_rounds_a_half_cent_up() -> None:
    """AC (HIP-77): 0.005 rounds half-up to 0.01 — Postgres
    round(numeric, 2) is half-away-from-zero, and these totals are
    non-negative."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-MIA")
    persistence.insert_whale_trade(
        conn,
        _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-MIA", "yes", count_fp="0.005"),
        Decimal("1.00"),
    )
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_home_volume"] == Decimal("0.01")
    assert row["whale_away_volume"] == Decimal("0")


def test_whale_no_trade_flips_at_the_raw_price_then_rounds() -> None:
    """AC (HIP-72 contract, unchanged): a taker NO trade still increments
    the OPPOSITE outcome's bucket at the raw trade price; rounding applies
    after normalization. 123.456 x $0.37 raw = 45.67872 -> away 45.68 (the
    $0.63 complement would give 77.78 — the raw price is what lands)."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-MIA")  # YES code MIA = home
    trade = _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-MIA", "no", count_fp="123.456")
    persistence.insert_whale_trade(conn, trade, Decimal("0.37"))
    row = conn.events["KXNBAGAME-26NOV24BOSMIA"]
    assert row["whale_away_volume"] == Decimal("45.68")
    assert row["whale_home_volume"] == Decimal("0")


def test_aggregate_update_follows_the_trade_insert_on_the_same_connection() -> None:
    """AC: the trade row and the aggregate update are issued on the same
    connection, insert first, so the caller's single commit covers both."""
    conn = FakeConn()
    _seed_event_with_market(conn, "KXNBAGAME-26NOV24BOSMIA-BOS")
    conn.statements.clear()
    persistence.insert_whale_trade(
        conn, _aggregate_trade("KXNBAGAME-26NOV24BOSMIA-BOS", "yes"), Decimal("0.89")
    )
    writes = [
        s for s in conn.statements if s.startswith(("insert into whale_trades", "update kalshi"))
    ]
    assert len(writes) == 2
    assert writes[0].startswith("insert into whale_trades")
    assert writes[1].startswith("update kalshi_events set whale_away_volume")


def test_unparseable_ticker_still_inserts_the_trade_but_skips_the_aggregate(
    capsys: pytest.CaptureFixture,
) -> None:
    """A trade whose ticker fails normalization still persists its row (the
    insert-succeeds/broadcast-skips behavior); only the aggregate update is
    skipped, with a warning naming the market on stderr."""
    conn = FakeConn()
    _seed_event_with_market(conn, "MKT-AAA")
    conn.statements.clear()
    row_id = persistence.insert_whale_trade(
        conn, _aggregate_trade("MKT-AAA", "yes"), Decimal("0.89")
    )
    assert isinstance(row_id, int)
    assert len(conn.whale_trades) == 1  # the trade row persists
    assert conn.writes("kalshi_events") == []  # only the aggregate is skipped
    assert "MKT-AAA" in capsys.readouterr().err


# --- normalize_whale_trade: the yes-normalized broadcast payload (HIP-57) ---


def _raw_trade(**overrides) -> dict:
    trade = {
        "market_ticker": "KXNBAGAME-26NOV24BOSMIA-BOS",
        "taker_outcome_side": "yes",
        "taker_book_side": "yes",
        "count_fp": "3000",
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }
    trade.update(overrides)
    return trade


def test_normalize_whale_trade_side_yes_passes_the_outcome_and_price_through() -> None:
    """A yes-side taker bought the market's own YES contract: the outcome is
    the ticker's YES code at the stored (taker-side) price, unchanged."""
    payload = normalize_whale_trade(_raw_trade(), Decimal("0.89"))
    assert payload == {
        "market_ticker": "KXNBAGAME-26NOV24BOSMIA-BOS",
        "away": "BOS",
        "home": "MIA",
        "outcome": "BOS",
        "count_fp": 3000.0,
        "price": 0.89,
        "notional_dollars": 2670.0,  # 3000 x $0.89 — the money that moved
        "is_block_trade": False,
        "ts_ms": 1732492800000,
    }


def test_normalize_whale_trade_side_no_maps_to_the_complement_outcome() -> None:
    """AC fixture: a stored trade with side=no and price_dollars=0.37 on
    KXNFLGAME-26NOV30CARTB-CAR normalizes to the complement outcome TB at
    the raw taker-side price 0.37 (HIP-72: the side flips, the price does
    not — no 1 - p complement)."""
    trade = _raw_trade(
        market_ticker="KXNFLGAME-26NOV30CARTB-CAR",
        taker_outcome_side="no",
        taker_book_side="no",
        count_fp="8000",
        is_block_trade=True,
    )
    payload = normalize_whale_trade(trade, Decimal("0.37"))
    assert payload["away"] == "CAR"
    assert payload["home"] == "TB"
    assert payload["outcome"] == "TB"
    assert payload["price"] == 0.37  # raw taker-side price, unchanged
    assert payload["notional_dollars"] == 2960.0  # 8000 x $0.37 taker-side
    assert payload["is_block_trade"] is True


@pytest.mark.parametrize(
    "ticker",
    [
        "MKT-AAA",  # no <event>-<yes code> shape / unknown series
        "KXNBAGAME-26NOV24BOSMIA",  # no YES-code suffix at all
        "KXNFLGAME-26NOV30CARTB-ATL",  # YES code in neither away nor home
        "KXNBAGAME-26NOV24XXXXXX-BOS",  # team segment does not parse
    ],
    ids=["unknown-series", "no-yes-code", "yes-code-not-in-matchup", "bad-team-segment"],
)
def test_normalize_whale_trade_unparseable_tickers_raise_instead_of_guessing(
    ticker: str,
) -> None:
    """The outcome is never guessed: any ticker the shared parse rule cannot
    resolve raises ValueError (the caller logs and skips the broadcast)."""
    with pytest.raises(ValueError):
        normalize_whale_trade(_raw_trade(market_ticker=ticker), Decimal("0.50"))


def test_normalize_whale_trade_cfb_side_yes_passes_the_outcome_and_price_through() -> None:
    """AC: a CFB whale trade normalizes off its KXNCAAFGAME market ticker —
    the yes-side taker bought the YES code at the raw price."""
    trade = _raw_trade(market_ticker="KXNCAAFGAME-26DEC05TEXUGA-TEX")
    payload = normalize_whale_trade(trade, Decimal("0.62"))
    assert payload["market_ticker"] == "KXNCAAFGAME-26DEC05TEXUGA-TEX"
    assert payload["away"] == "TEX"
    assert payload["home"] == "UGA"
    assert payload["outcome"] == "TEX"
    assert payload["price"] == 0.62
    assert payload["notional_dollars"] == 1860.0  # 3000 x $0.62


def test_normalize_whale_trade_cfb_side_no_maps_to_the_complement_outcome() -> None:
    """AC: a no-side taker on a CFB market bought the complement team at the
    raw taker-side price (HIP-72: the side flips, the price never does)."""
    trade = _raw_trade(
        market_ticker="KXNCAAFGAME-26DEC05NAUSDAK-SDAK",
        taker_outcome_side="no",
        taker_book_side="no",
    )
    payload = normalize_whale_trade(trade, Decimal("0.41"))
    assert payload["away"] == "NAU"
    assert payload["home"] == "SDAK"
    assert payload["outcome"] == "NAU"
    assert payload["price"] == 0.41


def test_normalize_whale_trade_unknown_side_raises() -> None:
    with pytest.raises(ValueError):
        normalize_whale_trade(_raw_trade(taker_outcome_side="both"), Decimal("0.50"))


# --- publish_whale_trade: Realtime broadcast-from-database (HIP-57) ---


def test_publish_whale_trade_sends_the_payload_on_the_whale_trades_channel() -> None:
    conn = FakeConn()
    payload = {"id": 7, "outcome": "TB", "price": 0.63}
    persistence.publish_whale_trade(conn, payload)
    assert conn.broadcasts == [payload]
    (statement,) = [s for s in conn.statements if "realtime.send" in s]
    assert "'whale_trade'" in statement  # broadcast event name
    assert "'whale-trades'" in statement  # channel topic


# --- fetch_markets_pending_result / set_winning_side (HIP-40) ---


def _seed_market(conn: FakeConn, ticker: str, espn_start_ts: str | None) -> None:
    """Persist one event (with the given scheduled start) and one market."""
    event_id = persistence.upsert_event(
        conn, _event_record(event_ticker=f"EV-{ticker}", espn_start_ts=espn_start_ts)
    )
    persistence.upsert_market(conn, event_id, MarketRecord(ticker, "t", None))


def test_pending_result_boundary_at_exactly_three_hours_is_inclusive() -> None:
    """AC: the eligibility window is inclusive at exactly now-3h; one second
    inside the window (a later start) is excluded."""
    conn = FakeConn()
    cutoff = datetime(2026, 11, 25, 2, 0, tzinfo=UTC)
    _seed_market(conn, "M-AT-CUTOFF", "2026-11-25T02:00:00+00:00")  # exactly 3h past
    _seed_market(conn, "M-TOO-RECENT", "2026-11-25T02:00:01+00:00")  # 3h - 1s
    assert persistence.fetch_markets_pending_result(conn, cutoff) == ["M-AT-CUTOFF"]


def test_pending_result_excludes_markets_whose_event_has_no_start_time() -> None:
    """AC: a NULL espn_start_ts is never eligible, however old the row is."""
    conn = FakeConn()
    _seed_market(conn, "M-NO-START", None)
    assert persistence.fetch_markets_pending_result(conn, datetime(2027, 1, 1, tzinfo=UTC)) == []


def test_pending_result_includes_markets_persisted_by_past_runs() -> None:
    """AC (backfill): eligibility is one query over the whole table — a row
    persisted long before this process started is returned like any other."""
    conn = FakeConn()
    _seed_market(conn, "M-ANCIENT", "2020-01-01T00:00:00+00:00")
    assert persistence.fetch_markets_pending_result(
        conn, datetime(2026, 11, 25, 2, 0, tzinfo=UTC)
    ) == ["M-ANCIENT"]


def test_pending_result_excludes_markets_with_a_recorded_winning_side() -> None:
    """AC: a non-NULL winning_side (including VOID) is never re-polled."""
    conn = FakeConn()
    _seed_market(conn, "M-SETTLED", "2020-01-01T00:00:00+00:00")
    _seed_market(conn, "M-OPEN", "2020-01-01T00:00:00+00:00")
    persistence.set_winning_side(conn, "M-SETTLED", "VOID")
    cutoff = datetime(2026, 11, 25, 2, 0, tzinfo=UTC)
    assert persistence.fetch_markets_pending_result(conn, cutoff) == ["M-OPEN"]


def test_set_winning_side_updates_only_the_target_row() -> None:
    conn = FakeConn()
    _seed_market(conn, "M-A", "2020-01-01T00:00:00+00:00")
    _seed_market(conn, "M-B", "2020-01-01T00:00:00+00:00")
    persistence.set_winning_side(conn, "M-A", "YES")
    assert conn.markets["M-A"]["winning_side"] == "YES"
    assert conn.markets["M-B"]["winning_side"] is None


# --- HIP-106: earnings events + per-market whale trades (no event aggregate) ---


def _earnings_event_record(**overrides) -> EventRecord:
    fields = {
        "event_ticker": "KXEARNINGSMENTIONNVDA-27FEB24",
        "title": "What will NVIDIA say during their next earnings call?",
        "url": "https://kalshi.com/markets/kxearningsmention/kxearningsmentionnvda-27feb24",
        "espn_start_ts": None,
        "away_team": None,
        "home_team": None,
        "markets": (
            MarketRecord(
                "KXEARNINGSMENTIONNVDA-27FEB24-TSMC", "TSMC mention", "2027-05-25T22:00:00Z"
            ),
        ),
        "event_date": "2027-02-24",
        "company_ticker": "NVDA",
    }
    fields.update(overrides)
    return EventRecord(**fields)


def test_earnings_event_inserts_with_null_teams_and_earnings_fields() -> None:
    """AC1/AC3: an earnings event persists with NULL away/home, no ESPN
    state, and its event_date/company_ticker stored (the date as a real
    date, so a re-ingest compares equal and stays a noop)."""
    from datetime import date

    conn = FakeConn()
    persistence.upsert_event(conn, _earnings_event_record())
    row = conn.events["KXEARNINGSMENTIONNVDA-27FEB24"]
    assert row["league"] == "EARNINGS"
    assert row["away_team"] is None
    assert row["home_team"] is None
    assert row["espn_start_ts"] is None
    assert row["event_date"] == date(2027, 2, 24)
    assert row["company_ticker"] == "NVDA"


def test_earnings_event_reingest_is_a_noop_and_a_changed_field_updates() -> None:
    """The read-compare-write guarantee holds for earnings rows: identical
    re-ingest issues no write; a changed title updates in place."""
    conn = FakeConn()
    persistence.upsert_event(conn, _earnings_event_record())
    conn.statements.clear()
    persistence.upsert_event(conn, _earnings_event_record())
    assert conn.writes("kalshi_events") == []  # noop: no UPDATE issued
    persistence.upsert_event(conn, _earnings_event_record(title="Renamed call"))
    assert len(conn.writes("kalshi_events")) == 1
    assert conn.events["KXEARNINGSMENTIONNVDA-27FEB24"]["title"] == "Renamed call"


def test_earnings_whale_trade_inserts_the_row_but_no_event_aggregate(
    capsys: pytest.CaptureFixture,
) -> None:
    """AC2: a whale trade on an earnings market persists with its market
    attribution, and NO event-level aggregate is computed or stored — the
    skip is by design, so nothing warns."""
    conn = FakeConn()
    market_ticker = "KXEARNINGSMENTIONNVDA-27FEB24-TSMC"
    event_id = persistence.upsert_event(conn, _earnings_event_record())
    persistence.upsert_market(conn, event_id, MarketRecord(market_ticker, "TSMC mention", None))
    conn.statements.clear()
    trade = _aggregate_trade(market_ticker, "yes")
    row_id = persistence.insert_whale_trade(conn, trade, Decimal("0.89"))
    assert isinstance(row_id, int)
    (row,) = conn.whale_trades
    assert row["market_ticker"] == market_ticker
    assert row["kalshi_market_id"] == conn.markets[market_ticker]["id"]
    assert row["price_dollars"] == Decimal("0.89")
    event_row = conn.events["KXEARNINGSMENTIONNVDA-27FEB24"]
    assert event_row["whale_home_volume"] == Decimal("0")  # no aggregate, ever
    assert event_row["whale_away_volume"] == Decimal("0")
    assert conn.writes("kalshi_events") == []  # no aggregate UPDATE issued
    assert capsys.readouterr().err == ""  # an explicit skip, not a warning
