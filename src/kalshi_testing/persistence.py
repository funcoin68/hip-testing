"""Supabase persistence for Kalshi events (NBA, NFL, CFB, earnings), markets, and whale trades.

Configuration comes from ``SUPABASE_DB_URI`` (a libpq connection string
without an embedded password) and ``SUPABASE_DB_PW``, loaded from the
environment (the package ``__init__`` loads the repo-root ``.env`` first).
Both are required: a missing or blank variable raises
``MissingSupabaseCredentialError`` at startup rather than silently skipping
persistence.

Event/market ingestion is idempotent read-compare-write: each record is
compared field-by-field against the stored row (``plan_upsert``), inserted
when absent, updated in place when a field changed, and left completely
untouched — no UPDATE statement is issued, so the ``updated_at`` trigger
never fires — when nothing changed. ``Decimal`` arithmetic is used for all
money quantities; Kalshi sends them as strings and floats never touch them.

A trade is a whale when ``count_fp * price_dollars`` is strictly above
``WHALE_THRESHOLD_DOLLARS`` (exactly $2499 is not a whale) AND the price is
below ``WHALE_MAX_PRICE_DOLLARS`` ($0.90) — a trade priced at or above the
cutoff is never a whale, whatever its notional. The stored
``price_dollars`` is the taker-side price: the yes price for a "yes" taker,
the no price for a "no" taker.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from decimal import Decimal, InvalidOperation
from typing import TYPE_CHECKING, Any

from kalshi_testing.nba_scanner import (
    CFB,
    EARNINGS_SERIES_TICKER,
    NCAAF_SERIES_TICKER,
    NFL,
    NFL_SERIES_TICKER,
    SERIES_TICKER,
    _parse_ticker_suffix,
    classify_league,
)

if TYPE_CHECKING:
    from kalshi_testing.nba_scanner import EventRecord, MarketRecord

# A trade whose notional is strictly above this many dollars is a whale.
WHALE_THRESHOLD_DOLLARS = Decimal("2499")

# Trades priced at or above this many dollars per contract are never whales.
WHALE_MAX_PRICE_DOLLARS = Decimal("0.90")

_EVENT_FIELDS = (
    "event_ticker",
    "title",
    "url",
    "espn_start_ts",
    "away_team",
    "home_team",
    "espn_status",
    "espn_end_ts",
    "espn_period",
    "espn_time_remaining",
    "espn_home_score",
    "espn_away_score",
    "league",
    "event_date",
    "company_ticker",
)
# Latest-state live columns: ordinary compared fields while the game is
# live, frozen (stored value wins) once espn_end_ts is set.
_LIVE_STATE_FIELDS = (
    "espn_period",
    "espn_time_remaining",
    "espn_home_score",
    "espn_away_score",
)
_MARKET_FIELDS = ("event_id", "market_ticker", "title", "close_time")


class MissingSupabaseCredentialError(RuntimeError):
    """Raised when SUPABASE_DB_URI or SUPABASE_DB_PW is unset, empty, or whitespace-only."""


@dataclass(frozen=True)
class DbConfig:
    """Supabase connection config. ``password`` is repr-redacted, but note
    that ``dataclasses.asdict``/``vars`` still expose it in cleartext —
    never pass either to logs or exception messages."""

    uri: str
    password: str = field(repr=False)


def load_db_config(env: Mapping[str, str] | None = None) -> DbConfig:
    """Build a DbConfig from the environment, failing visibly on missing input."""
    source = os.environ if env is None else env
    uri = source.get("SUPABASE_DB_URI", "")
    if not uri.strip():
        raise MissingSupabaseCredentialError(
            "SUPABASE_DB_URI is not set (or is empty). Provide the Supabase "
            "Postgres connection string (without an embedded password) via the "
            "environment; never hardcode one."
        )
    password = source.get("SUPABASE_DB_PW", "")
    if not password.strip():
        raise MissingSupabaseCredentialError(
            "SUPABASE_DB_PW is not set (or is empty). Provide the Supabase "
            "database password via the environment; never hardcode one."
        )
    return DbConfig(uri=uri, password=password)


def connect(config: DbConfig):
    """Open a psycopg connection — the module's only live-database seam.

    The driver import is lazy so unit tests (which use fake connections)
    never require psycopg to be installed. TLS is fail-closed: unless the
    URI sets its own ``sslmode`` (e.g. ``verify-full``), ``sslmode=require``
    is forced so a misconfigured URI cannot silently downgrade the
    SUPABASE_DB_PW to a plaintext connection (libpq's default ``prefer``
    would).
    """
    import psycopg

    kwargs: dict[str, Any] = {"password": config.password}
    if not _uri_sets_sslmode(config.uri):
        kwargs["sslmode"] = "require"
    return psycopg.connect(config.uri, **kwargs)


def _uri_sets_sslmode(uri: str) -> bool:
    """True when the connection string carries an ``sslmode`` setting.

    The URI query string is parsed with ``urllib.parse`` rather than
    substring-matched so an ``sslmode=`` appearing inside another
    parameter's value cannot suppress the forced ``sslmode=require`` (which
    would let libpq's ``prefer`` default downgrade the connection to
    plaintext). The keyword/value libpq format (``host=... sslmode=...``)
    is matched on a whitespace-delimited token for the same reason.
    """
    query = urllib.parse.urlsplit(uri).query
    if "sslmode" in urllib.parse.parse_qs(query):
        return True
    return re.search(r"(?:^|\s)sslmode\s*=", uri) is not None


def side_price_dollars(trade: Mapping[str, Any]) -> Decimal:
    """The taker-side dollar price of one trade: ``yes_price_dollars`` when
    ``taker_outcome_side`` is "yes", ``no_price_dollars`` when it is "no".

    An unknown side or a missing/malformed price raises ``ValueError`` —
    the side is never silently guessed.
    """
    side = trade.get("taker_outcome_side")
    if side == "yes":
        key = "yes_price_dollars"
    elif side == "no":
        key = "no_price_dollars"
    else:
        raise ValueError(f"unknown taker_outcome_side {side!r} — cannot pick a side-matched price")
    raw = trade.get(key)
    if raw is None:
        raise ValueError(f"trade is missing {key}")
    try:
        return Decimal(str(raw))
    except InvalidOperation as exc:
        raise ValueError(f"malformed {key} {raw!r}") from exc


def normalize_whale_trade(trade: Mapping[str, Any], price_dollars: Decimal) -> dict[str, Any]:
    """The yes-normalized broadcast payload for one persisted whale trade.

    ``price_dollars`` is the taker-side price from ``side_price_dollars``.
    The market ticker is ``<event_ticker>-<YES_CODE>``; the event ticker
    encodes the ordered away/home Kalshi team codes (parsed by the shared
    ``nba_scanner._parse_ticker_suffix`` rule, so this producer and the
    whale-trades edge function emit identical codes). A "yes" taker bought
    the YES code at ``price_dollars`` (passthrough); a "no" taker bought the
    complement — the other of {away, home} — at the same raw
    ``price_dollars`` (HIP-72: the side flips, the price never does).
    ``notional_dollars`` is ``count_fp x price_dollars``, the money that
    actually moved, unchanged by normalization. An unknown side, series, or
    yes code, or an unparseable ticker, raises ``ValueError`` — the outcome
    is never guessed.
    """
    side = trade["taker_outcome_side"]
    if side not in ("yes", "no"):
        raise ValueError(f"unknown taker_outcome_side {side!r} — cannot normalize")
    market_ticker = trade["market_ticker"]
    event_ticker, sep, yes_code = market_ticker.rpartition("-")
    if not sep or not event_ticker or not yes_code:
        raise ValueError(f"market ticker {market_ticker!r} is not <event_ticker>-<YES_CODE>")
    series = event_ticker.split("-", 1)[0]
    if series == SERIES_TICKER:
        parsed = _parse_ticker_suffix(event_ticker)  # NBA: fixed 3+3 split
    elif series == NFL_SERIES_TICKER:
        parsed = _parse_ticker_suffix(event_ticker, NFL)  # NFL: known-code split
    elif series == NCAAF_SERIES_TICKER:
        parsed = _parse_ticker_suffix(event_ticker, CFB)  # CFB: known-code split
    else:
        raise ValueError(f"market ticker {market_ticker!r} has unknown series {series!r}")
    if parsed is None:
        raise ValueError(f"market ticker {market_ticker!r} does not encode away/home teams")
    _, away, home = parsed
    if yes_code == away:
        complement = home
    elif yes_code == home:
        complement = away
    else:
        raise ValueError(
            f"yes code {yes_code!r} is neither away ({away}) nor home ({home}) "
            f"in market ticker {market_ticker!r}"
        )
    try:
        count_fp = Decimal(str(trade["count_fp"]))
    except InvalidOperation as exc:
        raise ValueError(f"malformed count_fp {trade['count_fp']!r}") from exc
    outcome, price = (yes_code, price_dollars) if side == "yes" else (complement, price_dollars)
    return {
        "market_ticker": market_ticker,
        "away": away,
        "home": home,
        "outcome": outcome,
        "count_fp": float(count_fp),
        "price": float(price),
        "notional_dollars": float(count_fp * price_dollars),
        "is_block_trade": bool(trade["is_block_trade"]),
        "ts_ms": int(trade["ts_ms"]),
    }


def publish_whale_trade(conn, payload: Mapping[str, Any]) -> None:
    """Broadcast one normalized whale trade to Realtime subscribers.

    Uses broadcast-from-database (``realtime.send``) over the existing psycopg
    seam, so no extra secrets are needed; the channel is public
    (``is_private=false``) because ``whale_trades`` is already anon-readable
    via RLS. Callers treat a failure here as non-fatal: the trade is already
    persisted and the next trade must still ingest.
    """
    conn.execute(
        "select realtime.send(%s::jsonb, 'whale_trade', 'whale-trades', false)",
        (json.dumps(payload),),
    )


def is_whale(count_fp: Any, price_dollars: Decimal) -> bool:
    """True when ``count_fp * price_dollars`` is strictly above $2499 AND the
    price is below ``WHALE_MAX_PRICE_DOLLARS``.

    Exactly $2499 is not a whale, and a price at or above the $0.90 cutoff
    disqualifies the trade regardless of notional. ``count_fp`` arrives as a
    string; a malformed value raises ``ValueError``.
    """
    try:
        count = Decimal(str(count_fp))
    except InvalidOperation as exc:
        raise ValueError(f"malformed count_fp {count_fp!r}") from exc
    if price_dollars >= WHALE_MAX_PRICE_DOLLARS:
        return False
    return count * price_dollars > WHALE_THRESHOLD_DOLLARS


def plan_upsert(existing: Mapping[str, Any] | None, new: Mapping[str, Any]) -> str:
    """Decide what to do with ``new`` given the stored row: "insert" when no
    row exists, "noop" when every managed field already matches (extra keys
    on ``existing`` such as ``id`` are ignored), "update" otherwise."""
    if existing is None:
        return "insert"
    if all(existing.get(key) == value for key, value in new.items()):
        return "noop"
    return "update"


def _iso_to_datetime(value: str | None) -> datetime | None:
    """Parse an ISO 8601 timestamp for a timestamptz column (None passes
    through). A naive input is treated as UTC so the parsed value always
    compares equal to the timezone-aware value the column returns —
    otherwise every re-ingest would compare unequal and UPDATE the row,
    defeating the untouched-when-unchanged guarantee."""
    if not value:
        return None
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _iso_to_date(value: str | None) -> date | None:
    """Parse an ISO ``YYYY-MM-DD`` string for a date column (None passes
    through). Same reason as ``_iso_to_datetime``: a stored date comes back
    as ``datetime.date``, so the compared value must be one too or every
    re-ingest would UPDATE the row."""
    if not value:
        return None
    return date.fromisoformat(value)


def upsert_event(conn, record: EventRecord) -> int:
    """Insert or update one ``kalshi_events`` row and return its id.

    A record matching the stored row issues no write at all; a changed
    record is updated in place (same id), so re-ingesting an event never
    creates a second row. ``espn_status`` is an ordinary compared field —
    rewritten whenever ESPN's value changes. ``espn_end_ts`` follows the
    first-seen-completed rule: once a non-null end time is stored, later
    scans never overwrite it (the stored value wins before the comparison,
    so an already-final event re-scanned unchanged is a noop); an event not
    yet completed stores NULL — never a sentinel.

    The live-state columns (``espn_period``/``espn_time_remaining``/
    ``espn_home_score``/``espn_away_score``) are latest-state while the game
    is live: each scan with changed values overwrites them. Once the stored
    row's ``espn_end_ts`` is non-null (game over), the stored live values
    win before the comparison too — the scan that first observes the final
    status is the one that writes the final period/clock/score, and no
    later scan changes them.

    ``league`` is derived from the immutable ``event_ticker``
    (``classify_league``) and rides along as an ordinary compared field: a
    pre-migration row whose stored league is still NULL gets it written on
    the next re-ingest; a matching league keeps the scan a noop.

    ``event_date``/``company_ticker`` are the earnings fields (HIP-106):
    set on earnings events, NULL on sports events — ordinary compared
    fields either way.
    """
    new = {
        "event_ticker": record.event_ticker,
        "title": record.title,
        "url": record.url,
        "espn_start_ts": _iso_to_datetime(record.espn_start_ts),
        "away_team": record.away_team,
        "home_team": record.home_team,
        "espn_status": record.espn_status,
        "espn_end_ts": _iso_to_datetime(record.espn_end_ts),
        "espn_period": record.espn_period,
        "espn_time_remaining": record.espn_time_remaining,
        "espn_home_score": record.espn_home_score,
        "espn_away_score": record.espn_away_score,
        "league": classify_league(record.event_ticker),
        "event_date": _iso_to_date(record.event_date),
        "company_ticker": record.company_ticker,
    }
    row = conn.execute(
        "select id, event_ticker, title, url, espn_start_ts, away_team, home_team, "
        "espn_status, espn_end_ts, espn_period, espn_time_remaining, espn_home_score, "
        "espn_away_score, league, event_date, company_ticker "
        "from kalshi_events where event_ticker = %s",
        (record.event_ticker,),
    ).fetchone()
    existing = None if row is None else dict(zip(_EVENT_FIELDS, row[1:], strict=True))
    if existing is not None and existing["espn_end_ts"] is not None:
        # First-seen-completed: a stored end time — and the live state frozen
        # with it — is never overwritten.
        new["espn_end_ts"] = existing["espn_end_ts"]
        for name in _LIVE_STATE_FIELDS:
            new[name] = existing[name]
    action = plan_upsert(existing, new)
    if action == "insert":
        inserted = conn.execute(
            "insert into kalshi_events "
            "(event_ticker, title, url, espn_start_ts, away_team, home_team, "
            "espn_status, espn_end_ts, espn_period, espn_time_remaining, "
            "espn_home_score, espn_away_score, league, event_date, company_ticker) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) returning id",
            tuple(new[name] for name in _EVENT_FIELDS),
        ).fetchone()
        return inserted[0]
    if action == "update":
        conn.execute(
            "update kalshi_events set title = %s, url = %s, espn_start_ts = %s, "
            "away_team = %s, home_team = %s, espn_status = %s, espn_end_ts = %s, "
            "espn_period = %s, espn_time_remaining = %s, espn_home_score = %s, "
            "espn_away_score = %s, league = %s, event_date = %s, company_ticker = %s "
            "where event_ticker = %s",
            (
                new["title"],
                new["url"],
                new["espn_start_ts"],
                new["away_team"],
                new["home_team"],
                new["espn_status"],
                new["espn_end_ts"],
                new["espn_period"],
                new["espn_time_remaining"],
                new["espn_home_score"],
                new["espn_away_score"],
                new["league"],
                new["event_date"],
                new["company_ticker"],
                record.event_ticker,
            ),
        )
    return row[0]


def upsert_market(conn, event_id: int, record: MarketRecord) -> None:
    """Insert or update one ``kalshi_markets`` row under ``event_id``.

    Same read-compare-write semantics as ``upsert_event``: re-ingesting an
    unchanged market issues no write, so its ``updated_at`` never bumps.
    """
    new = {
        "event_id": event_id,
        "market_ticker": record.ticker,
        "title": record.title,
        "close_time": _iso_to_datetime(record.close_time),
    }
    row = conn.execute(
        "select id, event_id, market_ticker, title, close_time "
        "from kalshi_markets where market_ticker = %s",
        (record.ticker,),
    ).fetchone()
    existing = None if row is None else dict(zip(_MARKET_FIELDS, row[1:], strict=True))
    action = plan_upsert(existing, new)
    if action == "insert":
        conn.execute(
            "insert into kalshi_markets (event_id, market_ticker, title, close_time) "
            "values (%s, %s, %s, %s)",
            tuple(new[name] for name in _MARKET_FIELDS),
        )
    elif action == "update":
        conn.execute(
            "update kalshi_markets set event_id = %s, title = %s, close_time = %s "
            "where market_ticker = %s",
            (new["event_id"], new["title"], new["close_time"], record.ticker),
        )


def fetch_markets_pending_result(conn, cutoff: datetime) -> list[str]:
    """Market tickers eligible for a result poll: ``winning_side`` still NULL
    and the event's scheduled start at or before ``cutoff`` (callers pass
    now-3h, making the 3-hour window inclusive at the boundary).

    One query over the whole table: a NULL ``espn_start_ts`` is never
    eligible, rows persisted by past runs are returned like any other
    (backfill), and a market with a recorded side — VOID included — is never
    re-polled.
    """
    rows = conn.execute(
        "select m.market_ticker from kalshi_markets m "
        "join kalshi_events e on e.id = m.event_id "
        "where m.winning_side is null and e.espn_start_ts is not null "
        "and e.espn_start_ts <= %s",
        (cutoff,),
    ).fetchall()
    return [row[0] for row in rows]


def set_winning_side(conn, market_ticker: str, side: str) -> None:
    """Record the settled outcome ("YES"/"NO"/"VOID") on one market row.

    Deliberately separate from ``upsert_market``: re-ingestion read-compare-
    write must never clobber a recorded result, so its column list leaves
    ``winning_side`` untouched and this targeted UPDATE is the only writer.
    """
    conn.execute(
        "update kalshi_markets set winning_side = %s where market_ticker = %s",
        (side, market_ticker),
    )


def fetch_live_event_tickers(conn, now: datetime) -> list[str]:
    """Event tickers eligible for a live-state poll: scheduled start at or
    before ``now`` and ``espn_end_ts`` still NULL (not yet final).

    One query over the whole table: a NULL ``espn_start_ts`` (no ESPN match)
    is never eligible — the same rule result polling applies — and a row
    whose end time is set is frozen, so it is never re-polled.
    """
    rows = conn.execute(
        "select event_ticker from kalshi_events "
        "where espn_start_ts is not null and espn_start_ts <= %s and espn_end_ts is null",
        (now,),
    ).fetchall()
    return [row[0] for row in rows]


def update_event_live_state(
    conn,
    event_ticker: str,
    *,
    status: str,
    end_ts: str | None,
    period: int | None,
    clock: str | None,
    home_score: int | None,
    away_score: int | None,
) -> None:
    """Overwrite one live event's ESPN state: status, period, display clock,
    both scores, and the end time once the game is final.

    Deliberately separate from ``upsert_event`` (like ``set_winning_side``):
    the read-compare-write ingestion path never interacts with this writer.
    The ``espn_end_ts is null`` guard is the DB-level enforcement of the
    first-seen-completed rule: once a row is final — via this loop or a
    concurrent 4-hour scan — the UPDATE matches nothing and the frozen final
    state is never overwritten.
    """
    conn.execute(
        "update kalshi_events set espn_period = %s, espn_time_remaining = %s, "
        "espn_home_score = %s, espn_away_score = %s, espn_status = %s, espn_end_ts = %s "
        "where event_ticker = %s and espn_end_ts is null",
        (period, clock, home_score, away_score, status, _iso_to_datetime(end_ts), event_ticker),
    )


def insert_whale_trade(conn, trade: Mapping[str, Any], price_dollars: Decimal) -> int | None:
    """Append one whale trade row (immutable — there is no update path) and
    return its id.

    The row is linked to its market via ``kalshi_market_id``, resolved from
    ``kalshi_markets`` by ticker; a ticker with no matching market row is
    skipped with a warning on stderr instead of inserting an unlinked row,
    and ``None`` is returned so the caller never broadcasts a trade that was
    not persisted. ``price_dollars`` is the side-matched price from
    ``side_price_dollars``; a missing trade field raises ``KeyError`` before
    any write, so no partial row is ever inserted.

    After the insert, the parent event's HIP-75 whale volume aggregate is
    bumped on the same connection (so the caller's commit covers the trade
    row and the aggregate in one transaction): ``normalize_whale_trade``
    picks the side — taker YES adds to that outcome's total, taker NO flips
    to the complement — and ``count_fp * price_dollars`` (Decimal, never the
    float ``notional_dollars``) is added to that event column at the raw
    taker-side price, with the running total rounded to 2 decimal places
    half-up by Postgres ``round(numeric, 2)`` (HIP-77: 0.005 -> 0.01,
    123.456 -> 123.46). A ticker that fails normalization still keeps its
    inserted row; only the aggregate is skipped, with a stderr warning.

    Earnings markets (``KXEARNINGSMENTION`` prefix) are the explicit
    exception (HIP-106): the trade row persists with its market attribution,
    but NO event-level aggregate is computed or stored — per-market volumes
    are derived from ``whale_trades`` by the earnings-events edge function.
    The skip is by design, so it does not warn.
    """
    # Touch every trade field up front: a missing field raises KeyError
    # before any statement runs, preserving the no-partial-row guarantee.
    market_ticker = trade["market_ticker"]
    taker_outcome_side = trade["taker_outcome_side"]
    taker_book_side = trade["taker_book_side"]
    count_fp = Decimal(str(trade["count_fp"]))
    is_block_trade = bool(trade["is_block_trade"])
    ts_ms = int(trade["ts_ms"])
    market = conn.execute(
        "select id, event_id from kalshi_markets where market_ticker = %s",
        (market_ticker,),
    ).fetchone()
    if market is None:
        print(
            f"whale trade skipped: no kalshi_markets row for market {market_ticker}",
            file=sys.stderr,
            flush=True,
        )
        return None
    inserted = conn.execute(
        "insert into whale_trades (market_ticker, kalshi_market_id, taker_outcome_side, "
        "taker_book_side, count_fp, price_dollars, is_block_trade, ts_ms) "
        "values (%s, %s, %s, %s, %s, %s, %s, %s) returning id",
        (
            market_ticker,
            market[0],
            taker_outcome_side,
            taker_book_side,
            count_fp,
            price_dollars,
            is_block_trade,
            ts_ms,
        ),
    ).fetchone()
    if market_ticker.startswith(EARNINGS_SERIES_TICKER):
        # HIP-106: earnings whale trades keep their per-market row but never
        # feed an event-level aggregate — there is no away/home outcome to
        # attribute. An explicit, quiet skip: the aggregate is out of scope
        # for earnings by design, not a normalization failure.
        return inserted[0]
    try:
        normalized = normalize_whale_trade(trade, price_dollars)
    except ValueError as exc:
        print(
            f"whale volume aggregate skipped for market {market_ticker}: {exc}",
            file=sys.stderr,
            flush=True,
        )
        return inserted[0]
    # The two column names are the fixed outcomes of this conditional, never
    # caller input, so the f-string cannot interpolate anything else.
    column = (
        "whale_home_volume" if normalized["outcome"] == normalized["home"] else "whale_away_volume"
    )
    conn.execute(
        f"update kalshi_events set {column} = round({column} + %s, 2) where id = %s",
        (count_fp * price_dollars, market[1]),
    )
    return inserted[0]
