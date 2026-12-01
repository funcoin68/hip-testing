"""One-off backfill of per-event home/away whale volume aggregates (HIP-75).

Recomputes ``kalshi_events.whale_home_volume``/``whale_away_volume`` from ALL
existing ``whale_trades`` rows under the same normalization the live ingest
path uses (``persistence.normalize_whale_trade``: taker YES adds
contracts x raw taker-side price to that outcome's side; taker NO flips the
side at the SAME raw price — no 1 - p complement), then rewrites every event
row's two columns from the recomputed totals, so stored totals equal a fresh
recomputation by construction and events with no trades are zeroed.
Idempotent — safe to re-run.

Trades that cannot be matched to a ``kalshi_events`` event (no market row for
``kalshi_market_id``, or a ticker that fails normalization) are never
silently skipped: each is listed by market ticker on stderr, counted in the
run summary, and makes ``main()`` exit non-zero.

Run manually with ``python -m kalshi_testing.whale_volume_backfill`` after
the HIP-75 migration is applied (staging first, then prod). It is not wired
into the server loop: the ticket asks for a reported run, not a daemon.
"""

from __future__ import annotations

import sys
from decimal import Decimal

from kalshi_testing import persistence
from kalshi_testing.persistence import normalize_whale_trade

_TRADE_FIELDS = (
    "market_ticker",
    "taker_outcome_side",
    "count_fp",
    "price_dollars",
    "is_block_trade",
    "ts_ms",
    "event_id",
)


def fetch_whale_trades_with_events(conn) -> list[dict]:
    """Every ``whale_trades`` row left-joined through ``kalshi_markets`` to
    its event id (``event_id`` is None when the market row is missing)."""
    rows = conn.execute(
        "select t.market_ticker, t.taker_outcome_side, t.count_fp, t.price_dollars, "
        "t.is_block_trade, t.ts_ms, m.event_id "
        "from whale_trades t left join kalshi_markets m on m.id = t.kalshi_market_id"
    ).fetchall()
    return [dict(zip(_TRADE_FIELDS, row, strict=True)) for row in rows]


def fetch_event_ids(conn) -> list[int]:
    """Every ``kalshi_events`` id, so events with no trades are zeroed too."""
    return [row[0] for row in conn.execute("select id from kalshi_events").fetchall()]


def backfill_whale_volumes(conn) -> dict[str, int]:
    """Rewrite every event's whale volume columns from a fresh recomputation.

    Returns ``{"matched", "unmatched", "events"}``: trades folded into a
    total, trades that could match no event (each listed on stderr), and
    event rows rewritten. The caller commits.
    """
    totals: dict[int, dict[str, Decimal]] = {}
    unmatched: list[str] = []
    matched = 0
    for trade in fetch_whale_trades_with_events(conn):
        if trade["event_id"] is None:
            unmatched.append(trade["market_ticker"])
            continue
        price_dollars = Decimal(str(trade["price_dollars"]))
        try:
            normalized = normalize_whale_trade(trade, price_dollars)
        except ValueError:
            unmatched.append(trade["market_ticker"])
            continue
        amount = Decimal(str(trade["count_fp"])) * price_dollars
        bucket = "home" if normalized["outcome"] == normalized["home"] else "away"
        event_totals = totals.setdefault(
            trade["event_id"], {"home": Decimal(0), "away": Decimal(0)}
        )
        event_totals[bucket] += amount
        matched += 1
    event_ids = fetch_event_ids(conn)
    zero = {"home": Decimal(0), "away": Decimal(0)}
    for event_id in event_ids:
        event_totals = totals.get(event_id, zero)
        # Same 2dp half-up invariant as the live write path (HIP-77):
        # round(numeric, 2) is half-away-from-zero; totals are non-negative.
        conn.execute(
            "update kalshi_events set whale_home_volume = round(%s, 2), "
            "whale_away_volume = round(%s, 2) where id = %s",
            (event_totals["home"], event_totals["away"], event_id),
        )
    for ticker in unmatched:
        print(f"whale volume backfill: unmatched trade market {ticker}", file=sys.stderr)
    print(
        f"whale volume backfill: {matched} matched, {len(unmatched)} unmatched, "
        f"{len(event_ids)} events rewritten",
        file=sys.stderr,
    )
    return {"matched": matched, "unmatched": len(unmatched), "events": len(event_ids)}


def main() -> None:
    """Operator entry point: connect with the env config, backfill, commit.
    Exits non-zero when any trade could not be matched to an event."""
    config = persistence.load_db_config()
    conn = persistence.connect(config)
    try:
        counts = backfill_whale_volumes(conn)
        conn.commit()
    finally:
        conn.close()
    if counts["unmatched"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
