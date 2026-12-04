"""Behavior tests for NBA market discovery (nba_scanner).

All REST interaction is mocked at the ``urllib.request.urlopen`` seam via
monkeypatch — these tests never open a socket. Time is fixed: NOW is
2026-11-24 23:00 UTC = 18:00 America/New_York (EST, UTC-5), which fixes the
ESPN fetch dates at 2026-11-24 through 2026-11-29 ET.

Every request is signed with a real Ed25519 test key generated at import —
signatures are verified cryptographically, and no key material lives here.
"""

import base64
import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, date, datetime

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from kalshi_testing import nba_scanner

REST = "https://demo-api.kalshi.co/trade-api/v2"
# 18:00 ET on 2026-11-24 (November -> EST, UTC-5).
NOW = datetime(2026, 11, 24, 23, 0, tzinfo=UTC)

# Generated at import: real signatures, zero key material in the repo.
_TEST_KEY = Ed25519PrivateKey.generate()
API_KEY_ID = "kalshi-test-key-id"
PRIVATE_KEY_PEM = _TEST_KEY.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.PKCS8,
    serialization.NoEncryption(),
).decode()


class _FakeResponse:
    """Minimal stand-in for an urllib response: context manager + read()."""

    def __init__(self, payload: dict) -> None:
        self._payload = payload

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *exc) -> bool:
        return False

    def read(self) -> bytes:
        if isinstance(self._payload, bytes):
            return self._payload
        return json.dumps(self._payload).encode()


def _stub_urlopen(
    monkeypatch: pytest.MonkeyPatch, pages: list, espn_page=None, espn_requests=None
) -> list:
    """Serve Kalshi `pages` (dicts or exceptions) in order; record every Kalshi
    request. Requests whose URL contains "espn" are routed to `espn_page` (a
    dict, raw bytes, an exception, or a list of per-date pages served in
    request order; defaults to an empty scoreboard) so the ESPN enrichment
    fetch never consumes a Kalshi page and is never recorded here. When
    `espn_requests` (a list) is passed, every ESPN request is appended to it
    so the request shape is assertable.
    """
    requests: list = []
    espn_served = 0

    def fake_urlopen(request, timeout=None):
        nonlocal espn_served
        if "espn" in request.full_url:
            if espn_requests is not None:
                espn_requests.append(request)
            page = {"events": []} if espn_page is None else espn_page
            if isinstance(page, list):
                page = page[espn_served]
            espn_served += 1
        else:
            requests.append(request)
            page = pages[len(requests) - 1]
        if isinstance(page, Exception):
            raise page
        return _FakeResponse(page)

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    return requests


def _events_page(tickers: list, cursor: str = "") -> dict:
    return {
        "events": [{"event_ticker": t, "series_ticker": "KXNBAGAME"} for t in tickers],
        "cursor": cursor,
    }


def _market(ticker: str, title: str, close_time: str) -> dict:
    return {"ticker": ticker, "title": title, "close_time": close_time}


# --- constants (the AC's 4-hour re-scan cadence and NBA series) ---


def test_rescan_interval_is_four_hours() -> None:
    assert nba_scanner.RESCAN_SECONDS == 4 * 3600


def test_series_ticker_is_nba_games() -> None:
    assert nba_scanner.SERIES_TICKER == "KXNBAGAME"


# --- fetch_open_events ---


def test_fetch_open_events_queries_nba_series_with_open_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests = _stub_urlopen(monkeypatch, [_events_page(["KXNBAGAME-EV1"])])
    events = nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)
    assert [e["event_ticker"] for e in events] == ["KXNBAGAME-EV1"]
    url = requests[0].full_url
    assert "series_ticker=KXNBAGAME" in url
    assert "status=open" in url


def test_fetch_open_events_follows_cursor_pagination(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests = _stub_urlopen(
        monkeypatch,
        [_events_page(["KXNBAGAME-EV1"], cursor="page-2"), _events_page(["KXNBAGAME-EV2"])],
    )
    events = nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)
    assert [e["event_ticker"] for e in events] == ["KXNBAGAME-EV1", "KXNBAGAME-EV2"]
    assert len(requests) == 2
    assert "cursor=page-2" in requests[1].full_url


def test_fetch_open_events_http_error_names_series(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_urlopen(
        monkeypatch,
        [urllib.error.HTTPError("https://x", 500, "Server Error", None, None)],
    )
    with pytest.raises(nba_scanner.EventMarketsError, match="KXNBAGAME"):
        nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)


def test_fetch_open_events_malformed_entry_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_urlopen(monkeypatch, [{"events": [{"no_ticker": True}], "cursor": ""}])
    with pytest.raises(nba_scanner.EventMarketsError, match="KXNBAGAME"):
        nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)


# --- fetch_event_markets (moved from server.py; returns full market entries) ---


def test_fetch_event_markets_returns_market_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    requests = _stub_urlopen(
        monkeypatch,
        [{"markets": [_market("M-1", "Will the X win", "2026-11-25T02:00:00Z")], "cursor": ""}],
    )
    markets = nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert markets == [_market("M-1", "Will the X win", "2026-11-25T02:00:00Z")]
    assert "event_ticker=KXNBAGAME-EV1" in requests[0].full_url


def test_fetch_event_markets_follows_cursor_pagination(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests = _stub_urlopen(
        monkeypatch,
        [
            {"markets": [_market("M-1", "t", "c")], "cursor": "page-2"},
            {"markets": [_market("M-2", "t", "c")], "cursor": ""},
        ],
    )
    markets = nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert [m["ticker"] for m in markets] == ["M-1", "M-2"]
    assert "cursor=page-2" in requests[1].full_url


def test_fetch_event_markets_zero_markets_returns_empty_list(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """No fail-fast: qualification is decided by discover_markets."""
    _stub_urlopen(monkeypatch, [{"markets": [], "cursor": ""}])
    assert nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM) == []


def test_fetch_open_events_fails_visibly_on_perpetual_cursor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A non-empty cursor that never ends must not loop until process kill."""
    page = _events_page(["KXNBAGAME-EV1"], cursor="never-ends")
    requests = _stub_urlopen(monkeypatch, [page] * nba_scanner.MAX_PAGES)
    with pytest.raises(nba_scanner.EventMarketsError, match="pagination exceeded"):
        nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(requests) == nba_scanner.MAX_PAGES


def test_fetch_event_markets_fails_visibly_on_perpetual_cursor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    page = {"markets": [_market("M-1", "t", "c")], "cursor": "never-ends"}
    requests = _stub_urlopen(monkeypatch, [page] * nba_scanner.MAX_PAGES)
    with pytest.raises(nba_scanner.EventMarketsError, match="pagination exceeded"):
        nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(requests) == nba_scanner.MAX_PAGES


def test_fetch_event_markets_http_error_names_event_ticker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_urlopen(
        monkeypatch,
        [urllib.error.HTTPError("https://x", 404, "Not Found", None, None)],
    )
    with pytest.raises(nba_scanner.EventMarketsError, match="KXNBAGAME-EV1"):
        nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)


# --- discover_markets ---


def test_discovers_all_markets_regardless_of_close_time(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every well-formed market is ingested regardless of close time: a
    market closing 2-3 days out (and beyond) is collected alongside the
    near-close markets, and no event is excluded for closing far out."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1", "KXNBAGAME-EV2"]),
            {
                "markets": [
                    _market("M-ML", "Will the Boston Celtics win", "2026-11-25T02:00:00Z"),
                    _market("M-TOTAL", "Celtics total points over 220.5", "2026-11-27T02:00:00Z"),
                    _market("M-FAR", "Will the Miami Heat win", "2026-12-01T02:00:00Z"),
                ],
                "cursor": "",
            },
            {  # EV2: single market closing 3 days out — still ingested
                "markets": [_market("M-OTHER", "Will the Knicks win", "2026-11-27T02:00:00Z")],
                "cursor": "",
            },
        ],
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {
        "KXNBAGAME-EV1": ["M-ML", "M-TOTAL", "M-FAR"],
        "KXNBAGAME-EV2": ["M-OTHER"],
    }
    assert len(requests) == 3  # one events fetch, then one markets fetch per event


def test_event_qualifies_on_any_market(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every well-formed market counts toward discovery: an event with any
    markets at all is included, however far out its markets close (HIP-36
    removed the HIP-34 money-line title predicate from qualification)."""
    _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1"]),
            {
                "markets": [
                    _market("M-TOTAL", "Celtics total points over 220.5", "2026-11-25T02:00:00Z"),
                    _market("M-ML", "Will the Boston Celtics win", "2026-11-29T02:00:00Z"),
                ],
                "cursor": "",
            },
        ],
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-EV1": ["M-TOTAL", "M-ML"]}


def test_no_qualifying_events_returns_empty_dict(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_urlopen(monkeypatch, [_events_page([])])
    assert nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM) == {}


def test_malformed_market_entry_raises_naming_event(monkeypatch: pytest.MonkeyPatch) -> None:
    """A market missing ticker/title/close_time must fail loudly, never be
    silently skipped (it could be the market that qualifies the event)."""
    _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1"]),
            {"markets": [{"ticker": "M-X", "close_time": "2026-11-25T02:00:00Z"}], "cursor": ""},
        ],
    )
    with pytest.raises(nba_scanner.EventMarketsError, match="KXNBAGAME-EV1"):
        nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)


def test_discovery_failure_on_events_fetch_names_series(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_urlopen(
        monkeypatch,
        [urllib.error.HTTPError("https://x", 503, "Unavailable", None, None)],
    )
    with pytest.raises(nba_scanner.EventMarketsError, match="KXNBAGAME"):
        nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)


def test_discovery_failure_on_markets_fetch_names_event(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1"]),
            urllib.error.HTTPError("https://x", 500, "Server Error", None, None),
        ],
    )
    with pytest.raises(nba_scanner.EventMarketsError, match="KXNBAGAME-EV1"):
        nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)


# --- HTTP 429 rate-limit retry (HIP-22) ---


def _http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://x", code, "error", None, None)


def _capture_sleep(monkeypatch: pytest.MonkeyPatch) -> list:
    """Record every time.sleep duration the scanner asks for (never really sleep)."""
    sleeps: list = []
    monkeypatch.setattr(nba_scanner.time, "sleep", sleeps.append)
    return sleeps


def test_event_markets_request_retries_429_then_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One 429 on an event's markets fetch is retried after the initial wait."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            urllib.error.HTTPError("https://x", 429, "Too Many Requests", None, None),
            {"markets": [_market("M-ML", "Will the X win", "2026-11-25T02:00:00Z")], "cursor": ""},
        ],
    )
    sleeps = _capture_sleep(monkeypatch)
    markets = nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert [m["ticker"] for m in markets] == ["M-ML"]
    assert len(requests) == 2
    assert sleeps == [nba_scanner.RETRY_INITIAL_WAIT]


def test_fetch_open_events_retries_429_then_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The backoff also applies at series level (fetch_open_events)."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            urllib.error.HTTPError("https://x", 429, "Too Many Requests", None, None),
            _events_page(["KXNBAGAME-EV1"]),
        ],
    )
    sleeps = _capture_sleep(monkeypatch)
    events = nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)
    assert [e["event_ticker"] for e in events] == ["KXNBAGAME-EV1"]
    assert len(requests) == 2
    assert sleeps == [nba_scanner.RETRY_INITIAL_WAIT]


def test_scan_skips_event_after_rate_limit_retries_exhausted(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """429 on every request for EV1's markets: backoff 1s/2s/4s, then the event
    is skipped loudly, the scan continues with EV2, and a skip/resolved summary
    is printed at the end."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1", "KXNBAGAME-EV2"]),
            *[_http_error(429)] * 4,  # EV1 markets: initial + 3 retries all 429
            {
                "markets": [_market("M-ML2", "Will the Knicks win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
    )
    sleeps = _capture_sleep(monkeypatch)
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-EV2": ["M-ML2"]}
    assert len(requests) == 6
    assert sleeps[:3] == [1.0, 2.0, 4.0]  # the 429 backoff
    # Everything after the backoff is ESPN request pacing, never a retry.
    assert set(sleeps[3:]) == {nba_scanner.ESPN_REQUEST_DELAY}
    err = capsys.readouterr().err
    assert "KXNBAGAME-EV1" in err
    assert "429" in err
    assert "1 event(s) skipped" in err
    assert "1 resolved" in err


def test_backoff_wait_is_capped_at_retry_max_wait(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An initial wait above the cap is clamped to RETRY_MAX_WAIT, not slept."""
    monkeypatch.setattr(nba_scanner, "RETRY_INITIAL_WAIT", 100.0)
    _stub_urlopen(
        monkeypatch,
        [
            _http_error(429),
            {"markets": [], "cursor": ""},
        ],
    )
    sleeps = _capture_sleep(monkeypatch)
    nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert sleeps == [nba_scanner.RETRY_MAX_WAIT]


@pytest.mark.parametrize("code", [401, 403, 404, 500])
def test_non_429_http_errors_fail_fast_without_sleep(
    monkeypatch: pytest.MonkeyPatch, code: int
) -> None:
    """401/403/404/5xx are never retried: one request, no sleep, EventMarketsError."""
    requests = _stub_urlopen(monkeypatch, [_http_error(code)])
    sleeps = _capture_sleep(monkeypatch)
    with pytest.raises(nba_scanner.EventMarketsError, match=f"HTTP {code}"):
        nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(requests) == 1
    assert sleeps == []


def test_clean_scan_has_no_rate_limit_sleeps_and_logs_no_rate_limit_output(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """No 429 anywhere: no retry/backoff sleep (only ESPN request pacing) and
    no retry/skip stderr output. (The ESPN enrichment pass still logs its
    start-time lines — HIP-26.)"""
    _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1"]),
            {
                "markets": [_market("M-ML", "Will the X win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
    )
    sleeps = _capture_sleep(monkeypatch)
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-EV1": ["M-ML"]}
    assert [s for s in sleeps if s != nba_scanner.ESPN_REQUEST_DELAY] == []
    err = capsys.readouterr().err
    assert "429" not in err
    assert "skipped" not in err
    assert "retry" not in err


def test_series_level_rate_limit_exhaustion_fails_scan_visibly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """429 exhausting retries on fetch_open_events has no event to skip: the
    whole scan fails (subclass keeps it catchable as EventMarketsError)."""
    _stub_urlopen(monkeypatch, [_http_error(429)] * 4)
    sleeps = _capture_sleep(monkeypatch)
    with pytest.raises(nba_scanner.RateLimitExhaustedError, match="429"):
        nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert sleeps == [1.0, 2.0, 4.0]


# --- API-key authentication on every REST request (HIP-23) ---


def _request_headers(request: urllib.request.Request) -> dict:
    """Request headers keyed lowercase (urllib re-cases header names)."""
    return {key.lower(): value for key, value in request.headers.items()}


def _verify_request_signature(request: urllib.request.Request) -> None:
    """The request's KALSHI-ACCESS-SIGNATURE must verify against the test
    public key over '<timestamp>GET<path-without-query>' — Kalshi's scheme."""
    headers = _request_headers(request)
    timestamp = headers["kalshi-access-timestamp"]
    path = urllib.parse.urlsplit(request.full_url).path
    message = f"{timestamp}GET{path}".encode()
    signature = base64.b64decode(headers["kalshi-access-signature"])
    _TEST_KEY.public_key().verify(signature, message)  # raises InvalidSignature on mismatch


def test_every_scan_request_carries_verifiable_kalshi_auth_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC1: every outgoing REST request — events fetch and markets fetch —
    carries all three KALSHI-ACCESS-* headers with a valid signature."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1"]),
            {
                "markets": [_market("M-ML", "Will the X win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
    )
    nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(requests) == 2
    for request in requests:
        headers = _request_headers(request)
        assert headers["kalshi-access-key"] == API_KEY_ID
        assert headers["kalshi-access-timestamp"].isdigit()
        _verify_request_signature(request)


def test_query_string_is_excluded_from_the_signed_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The events URL carries a query string; the signature verifies over the
    bare path and NOT over path+query (Kalshi rejects the latter)."""
    requests = _stub_urlopen(monkeypatch, [_events_page([])])
    nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM)
    (request,) = requests
    assert "?" in request.full_url
    headers = _request_headers(request)
    timestamp = headers["kalshi-access-timestamp"]
    signature = base64.b64decode(headers["kalshi-access-signature"])
    path = urllib.parse.urlsplit(request.full_url).path
    _TEST_KEY.public_key().verify(signature, f"{timestamp}GET{path}".encode())
    with pytest.raises(InvalidSignature):
        _TEST_KEY.public_key().verify(
            signature, f"{timestamp}GET{request.full_url[len(REST) :]}".encode()
        )


@pytest.mark.parametrize("code", [401, 403])
def test_rejected_credentials_raise_auth_error_without_retry(
    monkeypatch: pytest.MonkeyPatch, code: int
) -> None:
    """AC3: 401/403 name the auth failure and are never retried or slept on."""
    requests = _stub_urlopen(monkeypatch, [_http_error(code)])
    sleeps = _capture_sleep(monkeypatch)
    with pytest.raises(nba_scanner.KalshiAuthError, match=f"HTTP {code}") as excinfo:
        nba_scanner.fetch_event_markets(REST, "KXNBAGAME-EV1", API_KEY_ID, PRIVATE_KEY_PEM)
    assert "credentials" in str(excinfo.value)
    assert len(requests) == 1
    assert sleeps == []


def test_auth_failure_on_one_event_aborts_the_whole_scan(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC3: a 401 on one event's markets fetch must NOT become a per-event
    skip — the scan aborts before any further event is fetched, and never
    falls back to unsigned requests."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            _events_page(["KXNBAGAME-EV1", "KXNBAGAME-EV2"]),
            _http_error(401),
            _events_page(["KXNBAGAME-EV2"]),  # served only if the scan continued
        ],
    )
    sleeps = _capture_sleep(monkeypatch)
    with pytest.raises(nba_scanner.KalshiAuthError, match="KXNBAGAME-EV1"):
        nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(requests) == 2  # EV2's markets fetch never happened
    assert sleeps == []


@pytest.mark.parametrize(
    ("api_key_id", "private_key_pem"),
    [("", PRIVATE_KEY_PEM), ("   ", PRIVATE_KEY_PEM), (API_KEY_ID, ""), (API_KEY_ID, "  ")],
)
def test_blank_credentials_raise_before_any_request(
    monkeypatch: pytest.MonkeyPatch, api_key_id: str, private_key_pem: str
) -> None:
    """AC3: missing credentials fail before any request leaves the process —
    there is no unsigned fallback."""
    requests = _stub_urlopen(monkeypatch, [_events_page([])])
    with pytest.raises(nba_scanner.KalshiAuthError):
        nba_scanner.fetch_open_events(REST, api_key_id, private_key_pem)
    assert requests == []


# --- ESPN start-time enrichment, log-only (HIP-26, per-date fetch + ticker matching in HIP-27) ---


def _event(ticker: str, title: str) -> dict:
    return {"event_ticker": ticker, "series_ticker": "KXNBAGAME", "title": title}


def _espn_page(games: list) -> dict:
    """One ESPN scoreboard entry per (away_abbr, home_abbr, iso_start) triple,
    in the real scoreboard shape (competitions[0].competitors[*].team). A
    triple may be extended with (status_name, completed) — defaulting to
    ("STATUS_SCHEDULED", False) — a sixth element adds an explicit
    status.type.endTime, and a seventh adds live game state: a dict with
    optional "period" (status.period), "displayClock" (status.displayClock),
    and "scores" ((away, home) score pair for the competitors' score fields).
    """
    events = []
    for game in games:
        away, home, start = game[:3]
        status_name, completed = game[3:5] if len(game) > 3 else ("STATUS_SCHEDULED", False)
        status_type = {"name": status_name, "completed": completed}
        if len(game) > 5 and game[5] is not None:
            status_type["endTime"] = game[5]
        status = {"type": status_type}
        competitors = [
            {"homeAway": "away", "team": {"abbreviation": away}},
            {"homeAway": "home", "team": {"abbreviation": home}},
        ]
        if len(game) > 6:
            live = game[6]
            for key in ("period", "displayClock"):
                if key in live:
                    status[key] = live[key]
            if "scores" in live:
                away_score, home_score = live["scores"]
                competitors[0]["score"] = away_score
                competitors[1]["score"] = home_score
        events.append(
            {
                "date": start,
                "status": status,
                "competitions": [{"competitors": competitors}],
            }
        )
    return {"events": events}


def _kalshi_pages(tickers: list, market_tickers: list) -> list:
    """Events page + one single-market markets page per ticker."""
    return [
        {"events": [_event(t, "Boston Celtics at Miami Heat") for t in tickers], "cursor": ""},
        *[
            {"markets": [_market(m, "Will the X win", "2026-11-25T02:00:00Z")], "cursor": ""}
            for m in market_tickers
        ],
    ]


def test_espn_scoreboard_is_fetched_once_per_date_never_comma_joined(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC1/AC5: one scoreboard request per date, today through today+5
    ET (6 ET days), each ``dates=`` exactly one 8-digit date — never a
    comma-joined param, so no HTTP 400 for the normal span."""
    espn_requests: list = []
    _stub_urlopen(monkeypatch, [], espn_requests=espn_requests)
    assert nba_scanner.fetch_espn_games(NOW) == {}
    assert len(espn_requests) == 6
    dates = []
    for request in espn_requests:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(request.full_url).query)
        (value,) = query["dates"]
        assert "," not in value
        assert len(value) == 8 and value.isdigit()
        dates.append(value)
    assert dates == ["20261124", "20261125", "20261126", "20261127", "20261128", "20261129"]


def test_one_failing_date_raises_espn_fetch_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """AC4: any single date's failure raises EspnFetchError immediately — no
    silent partial merge of the remaining dates."""
    pages = [
        {"events": []},
        urllib.error.HTTPError("https://x", 400, "Bad Request", None, None),
    ]
    espn_requests: list = []
    _stub_urlopen(monkeypatch, [], espn_page=pages, espn_requests=espn_requests)
    with pytest.raises(nba_scanner.EspnFetchError, match="HTTP 400"):
        nba_scanner.fetch_espn_games(NOW)
    assert len(espn_requests) == 2  # stopped at the failing date


def test_espn_entry_without_competitor_abbreviations_is_skipped_with_a_warning(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """A game without competitor team abbreviations is skipped with a warning
    naming its identifiers; valid entries on the same page still parse."""
    malformed = {"id": "401937079", "date": "2026-11-25T02:00:00Z", "competitions": []}
    page = _espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")])
    page["events"].insert(0, malformed)
    _stub_urlopen(monkeypatch, [], espn_page=page)
    games = nba_scanner.fetch_espn_games(NOW)
    (game,) = games.values()
    assert game.start_ts == "2026-11-25T02:00:00+00:00"
    err = capsys.readouterr().err
    assert "skipping unparseable ESPN scoreboard game" in err
    assert "401937079" in err
    assert "matchup" in err


# --- ESPN status / end time on the record (HIP-55) ---


def test_espn_entry_without_a_status_block_is_skipped_with_a_warning(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """A game with no status.type.name/completed is skipped with a warning
    naming its identifiers, never silently defaulted; valid entries on the
    same page still parse."""
    malformed = {
        "id": "401937080",
        "name": "New York Knicks at Chicago Bulls",
        "date": "2026-11-25T02:00:00Z",
        "competitions": [
            {
                "competitors": [
                    {"homeAway": "away", "team": {"abbreviation": "NY"}},
                    {"homeAway": "home", "team": {"abbreviation": "CHI"}},
                ]
            }
        ],
    }
    page = _espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")])
    page["events"].insert(0, malformed)
    _stub_urlopen(monkeypatch, [], espn_page=page)
    games = nba_scanner.fetch_espn_games(NOW)
    (game,) = games.values()
    assert game.start_ts == "2026-11-25T02:00:00+00:00"
    err = capsys.readouterr().err
    assert "skipping unparseable ESPN scoreboard game" in err
    assert "401937080" in err
    assert "status" in err


def test_fetch_espn_games_returns_status_completed_and_no_end_for_pre_game(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A scheduled (not completed) game parses to its status name with
    completed False and no end time."""
    _stub_urlopen(
        monkeypatch,
        [],
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    games = nba_scanner.fetch_espn_games(NOW)
    (game,) = games.values()
    assert game.start_ts == "2026-11-25T02:00:00+00:00"
    assert game.status == "STATUS_SCHEDULED"
    assert game.completed is False
    assert game.end_ts is None


def test_fetch_espn_games_reads_an_explicit_end_time_when_present(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: when the ESPN payload carries an explicit end timestamp
    (status.type.endTime), it is stored verbatim (normalized to ISO)."""
    _stub_urlopen(
        monkeypatch,
        [],
        espn_page=_espn_page(
            [("BOS", "MIA", "2026-11-25T02:00:00Z", "STATUS_FINAL", True, "2026-11-25T04:07:00Z")]
        ),
    )
    (game,) = nba_scanner.fetch_espn_games(NOW).values()
    assert game.status == "STATUS_FINAL"
    assert game.completed is True
    assert game.end_ts == "2026-11-25T04:07:00+00:00"


def test_matched_completed_game_sets_end_candidate_to_scan_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a completed game with no explicit ESPN end gets the scan's own
    timestamp as the end-time candidate; the status reaches the record."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-24T17:00:00Z", "STATUS_FINAL", True)]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_status == "STATUS_FINAL"
    assert record.espn_end_ts == NOW.isoformat()


def test_matched_in_progress_game_has_status_but_null_end(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a not-yet-completed event stores NULL end time (no sentinel)."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z", "STATUS_IN_PROGRESS", False)]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_status == "STATUS_IN_PROGRESS"
    assert record.espn_end_ts is None


# --- live game state on the record (HIP-56) ---


def test_in_progress_nba_game_attaches_period_clock_and_score(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a live NBA game attaches period (status.period), time remaining
    (status.displayClock), and home/away score (the competitors' score keyed
    by homeAway) to the record."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page(
            [
                (
                    "BOS",
                    "MIA",
                    "2026-11-24T17:00:00Z",
                    "STATUS_IN_PROGRESS",
                    False,
                    None,
                    {"period": 3, "displayClock": "7:42", "scores": ("88", "91")},
                )
            ]
        ),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_status == "STATUS_IN_PROGRESS"
    assert record.espn_period == 3
    assert record.espn_time_remaining == "7:42"
    assert record.espn_away_score == 88
    assert record.espn_home_score == 91


def test_in_progress_nfl_game_attaches_period_clock_and_score(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: the same live-state fields attach for NFL — both sports share the
    scoreboard payload shape."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(
            [_nfl_event("KXNFLGAME-26NOV24BUFMIA", "Buffalo Bills at Miami Dolphins")],
            ["M-ML"],
        ),
        espn_page=_espn_page(
            [
                (
                    "BUF",
                    "MIA",
                    "2026-11-24T18:00:00Z",
                    "STATUS_IN_PROGRESS",
                    False,
                    None,
                    {"period": 2, "displayClock": "3:15", "scores": ("10", "14")},
                )
            ]
        ),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.espn_period == 2
    assert record.espn_time_remaining == "3:15"
    assert record.espn_away_score == 10
    assert record.espn_home_score == 14


def test_scheduled_game_attaches_no_live_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """AC: an event not yet started keeps NULL live-state — even when the
    scoreboard already carries placeholder values, nothing attaches before
    the game is in progress."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page(
            [
                (
                    "BOS",
                    "MIA",
                    "2026-11-25T02:00:00Z",
                    "STATUS_SCHEDULED",
                    False,
                    None,
                    {"period": 0, "displayClock": "0:00", "scores": ("0", "0")},
                )
            ]
        ),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_status == "STATUS_SCHEDULED"
    assert record.espn_period is None
    assert record.espn_time_remaining is None
    assert record.espn_home_score is None
    assert record.espn_away_score is None


def test_in_progress_game_with_omitted_live_fields_stays_null(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a field ESPN omits stays NULL — never fabricated. An in-progress
    game whose payload carries no period/displayClock/score attaches NULLs."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-24T17:00:00Z", "STATUS_IN_PROGRESS", False)]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_status == "STATUS_IN_PROGRESS"
    assert record.espn_period is None
    assert record.espn_time_remaining is None
    assert record.espn_home_score is None
    assert record.espn_away_score is None


@pytest.mark.parametrize(
    "live",
    [
        {"period": "3"},  # wrong type: string
        {"displayClock": 742},  # wrong type: number
        {"scores": ("abc", "91")},  # non-numeric score
    ],
)
def test_malformed_live_state_is_skipped_with_a_warning(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture, live: dict
) -> None:
    """A present but wrong-typed period/clock/score makes the entry
    unparseable: it is skipped with a warning, never silently dropped or
    coerced, and valid entries on the same page still parse."""
    page = _espn_page(
        [
            ("BOS", "MIA", "2026-11-24T17:00:00Z"),
            ("NY", "CHI", "2026-11-25T02:00:00Z", "STATUS_IN_PROGRESS", False, None, live),
        ]
    )
    _stub_urlopen(monkeypatch, [], espn_page=page)
    games = nba_scanner.fetch_espn_games(NOW)
    (game,) = games.values()
    assert game.start_ts == "2026-11-24T17:00:00+00:00"
    err = capsys.readouterr().err
    assert "skipping unparseable ESPN scoreboard game" in err
    assert "unparseable" in err


def test_match_log_line_carries_the_espn_status(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    err = capsys.readouterr().err
    assert "KXNBAGAME-26NOV24BOSMIA: ESPN scheduled start 2026-11-25T02:00:00" in err
    assert "STATUS_SCHEDULED" in err


def test_espn_match_logs_scheduled_start(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC1/AC4/AC5: a Kalshi event whose ticker matchup matches an ESPN game
    logs the scheduled start next to the ticker; the discovered set is
    unchanged and the only sleeps are the per-request ESPN pacing delays."""
    requests = _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    sleeps = _capture_sleep(monkeypatch)
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-26NOV24BOSMIA": ["M-ML"]}
    err = capsys.readouterr().err
    assert "KXNBAGAME-26NOV24BOSMIA: ESPN scheduled start 2026-11-25T02:00:00" in err
    assert len(requests) == 2  # events fetch + markets fetch, unchanged
    assert sleeps == [nba_scanner.ESPN_REQUEST_DELAY] * 6  # pacing only, no retries


def test_espn_results_from_all_dates_are_merged_for_matching(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC2: games returned on different per-date responses are all merged —
    events matching games from different dates each still get their start
    time logged (none lost to the per-date split), including a game on the
    last window date (today+5)."""
    pages = [
        _espn_page([("BOS", "MIA", "2026-11-25T00:30:00Z")]),  # 19:30 ET Nov 24
        _espn_page([("NY", "CHI", "2026-11-26T00:30:00Z")]),  # 19:30 ET Nov 25
        {"events": []},
        {"events": []},
        {"events": []},
        _espn_page([("LAL", "PHX", "2026-11-30T00:30:00Z")]),  # 19:30 ET Nov 29
    ]
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(
            ["KXNBAGAME-26NOV24BOSMIA", "KXNBAGAME-26NOV25NYKCHI", "KXNBAGAME-26NOV29LALPHX"],
            ["M-1", "M-2", "M-3"],
        ),
        espn_page=pages,
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {
        "KXNBAGAME-26NOV24BOSMIA": ["M-1"],
        "KXNBAGAME-26NOV25NYKCHI": ["M-2"],
        "KXNBAGAME-26NOV29LALPHX": ["M-3"],
    }
    err = capsys.readouterr().err
    assert "KXNBAGAME-26NOV24BOSMIA: ESPN scheduled start 2026-11-25T00:30:00" in err
    assert "KXNBAGAME-26NOV25NYKCHI: ESPN scheduled start 2026-11-26T00:30:00" in err
    assert "KXNBAGAME-26NOV29LALPHX: ESPN scheduled start 2026-11-30T00:30:00" in err


def test_espn_match_is_order_insensitive(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC3: the matchup key is a frozenset of the two abbreviations — ESPN
    listing the teams in the opposite order still matches the ticker."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("MIA", "BOS", "2026-11-25T02:00:00Z")]),
    )
    nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    err = capsys.readouterr().err
    assert "KXNBAGAME-26NOV24BOSMIA: ESPN scheduled start 2026-11-25T02:00:00" in err


def test_same_matchup_on_the_wrong_date_does_not_match(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC3: matching is date-constrained — a BOS/MIA game on Nov 25 ET does
    not match the Kalshi event for the Nov 24 BOS/MIA game."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-26T00:30:00Z")]),  # Nov 25 ET
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-26NOV24BOSMIA": ["M-ML"]}
    err = capsys.readouterr().err
    assert "no matching ESPN game" in err
    assert "ESPN scheduled start" not in err


def test_kalshi_gsw_matches_espn_gs(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC3: Kalshi/ESPN abbreviation drift is mapped — a ticker with GSW
    matches an ESPN game whose team abbreviation is GS."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24GSWMIA"], ["M-ML"]),
        espn_page=_espn_page([("GS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    err = capsys.readouterr().err
    assert "KXNBAGAME-26NOV24GSWMIA: ESPN scheduled start 2026-11-25T02:00:00" in err


def test_back_to_back_same_matchup_matches_each_date_unambiguously(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC2 (HIP-29): the same two teams playing on consecutive days yield two
    Kalshi events (26NOV25 / 26NOV26) and two ESPN games; the
    (team-pair, ticker date) key attaches each event its own start time —
    the match is unambiguous."""
    pages = [
        {"events": []},  # Nov 24 ET: no games
        _espn_page([("BOS", "MIA", "2026-11-26T00:30:00Z")]),  # 19:30 ET Nov 25
        _espn_page([("BOS", "MIA", "2026-11-27T00:30:00Z")]),  # 19:30 ET Nov 26
        {"events": []},
        {"events": []},
        {"events": []},
    ]
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV25BOSMIA", "KXNBAGAME-26NOV26BOSMIA"], ["M-1", "M-2"]),
        espn_page=pages,
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {
        "KXNBAGAME-26NOV25BOSMIA": ["M-1"],
        "KXNBAGAME-26NOV26BOSMIA": ["M-2"],
    }
    err = capsys.readouterr().err
    assert "KXNBAGAME-26NOV25BOSMIA: ESPN scheduled start 2026-11-26T00:30:00" in err
    assert "KXNBAGAME-26NOV26BOSMIA: ESPN scheduled start 2026-11-27T00:30:00" in err


def test_unparseable_event_ticker_is_logged_and_skipped(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC3 (HIP-29): a ticker with a missing/unparseable date is logged and
    skipped from ESPN matching — a distinct warning from the no-match case,
    no exception, and the event's markets are still discovered."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-EV1"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-EV1": ["M-ML"]}
    err = capsys.readouterr().err
    assert "KXNBAGAME-EV1" in err
    assert "skipping ESPN matching" in err
    assert "no matching ESPN game" not in err


def test_espn_no_match_logs_warning_and_ingest_still_succeeds(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC2: no matching ESPN game -> a warning naming the Kalshi event, no
    exception, and the event's markets are still discovered."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("NY", "CHI", "2026-11-25T02:00:00Z")]),
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-26NOV24BOSMIA": ["M-ML"]}
    err = capsys.readouterr().err
    assert "no matching ESPN game" in err
    assert "KXNBAGAME-26NOV24BOSMIA" in err


def test_event_five_days_out_without_espn_match_still_ingests(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC4 at the window edge: a Kalshi event 5 days out with no matching
    ESPN game in the 6-day window logs the no-match warning and still
    ingests normally — no crash, no dropped event."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV29BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")]),  # Nov 24 ET only
    )
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-26NOV29BOSMIA": ["M-ML"]}
    err = capsys.readouterr().err
    assert "no matching ESPN game" in err
    assert "KXNBAGAME-26NOV29BOSMIA" in err


@pytest.mark.parametrize(
    "espn_failure",
    [
        urllib.error.HTTPError("https://x", 503, "Unavailable", None, None),
        urllib.error.URLError("connection refused"),
        TimeoutError("timed out"),
        b"<html>not json</html>",
    ],
    ids=["http-error", "url-error", "timeout", "malformed-json"],
)
def test_espn_fetch_failure_logs_warning_without_raising(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture, espn_failure
) -> None:
    """AC3/AC4: an ESPN failure (HTTP error, connection error, timeout, or
    malformed body) logs a warning naming the affected Kalshi events, does not
    raise, and leaves the Kalshi request sequence byte-for-byte unchanged."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [_event("KXNBAGAME-EV1", "Boston Celtics at Miami Heat")],
                "cursor": "",
            },
            {
                "markets": [_market("M-ML", "Will the Boston Celtics win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
        espn_page=espn_failure,
    )
    sleeps = _capture_sleep(monkeypatch)
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {"KXNBAGAME-EV1": ["M-ML"]}
    err = capsys.readouterr().err
    assert "warning" in err
    assert "KXNBAGAME-EV1" in err
    assert [r.full_url for r in requests] == [
        f"{REST}/events?series_ticker=KXNBAGAME&status=open&limit=200",
        f"{REST}/markets?event_ticker=KXNBAGAME-EV1&limit=1000",
    ]
    assert sleeps == []


def test_mixed_scoreboard_attaches_start_times_and_skips_malformed_entry(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """A scoreboard page mixing one malformed game (an ESPN placeholder with
    no real matchup, the HIP-96 shape) with a valid game does not abort the
    batch: the event matching the valid game gets its start time, the other
    event logs its own no-match warning, the skip warning names the malformed
    entry's identifiers, and the aggregate fetch-failure warning never fires.
    """
    malformed = {
        "id": "401937079",
        "name": "TBD at TBD",
        "date": "2026-11-25T02:00:00Z",
        "competitions": [
            {
                "competitors": [
                    {"homeAway": "away", "team": {"abbreviation": "TBD", "displayName": "TBD"}},
                    {"homeAway": "home", "team": {"abbreviation": "TBD", "displayName": "TBD"}},
                ]
            }
        ],
        "status": {
            "type": {"name": "STATUS_SCHEDULED", "completed": False},
        },
    }
    page = _espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")])
    page["events"].append(malformed)
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA", "KXNBAGAME-26NOV24NYKCHI"], ["M-1", "M-2"]),
        espn_page=page,
    )
    records = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    by_ticker = {record.event_ticker: record for record in records}
    assert by_ticker["KXNBAGAME-26NOV24BOSMIA"].espn_start_ts == "2026-11-25T02:00:00+00:00"
    assert by_ticker["KXNBAGAME-26NOV24NYKCHI"].espn_start_ts is None
    err = capsys.readouterr().err
    assert "skipping unparseable ESPN scoreboard game" in err
    assert "401937079" in err
    assert "TBD at TBD" in err
    assert "no matching ESPN game for Kalshi event KXNBAGAME-26NOV24NYKCHI" in err
    assert "ESPN start-time fetch failed" not in err


# --- discover_events: EventRecord discovery for Supabase persistence (HIP-30) ---


def test_discover_events_returns_ordered_teams_and_market_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: records carry the ordered away/home ESPN abbreviations parsed from
    the ticker suffix, the event title, and each market's title/close_time."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [_event("KXNBAGAME-26NOV24BOSMIA", "Boston Celtics at Miami Heat")],
                "cursor": "",
            },
            {
                "markets": [
                    _market("M-ML", "Will the Celtics win", "2026-11-25T02:00:00Z"),
                    _market("M-SPREAD", "Celtics -5.5", "2026-11-25T02:30:00Z"),
                ],
                "cursor": "",
            },
        ],
        espn_page=_espn_page([("BOS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    records = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(records) == 1
    record = records[0]
    assert record.event_ticker == "KXNBAGAME-26NOV24BOSMIA"
    assert record.title == "Boston Celtics at Miami Heat"
    assert record.away_team == "BOS"  # ordered: away first, home second
    assert record.home_team == "MIA"
    assert record.espn_start_ts == "2026-11-25T02:00:00+00:00"
    assert [(m.ticker, m.title, m.close_time) for m in record.markets] == [
        ("M-ML", "Will the Celtics win", "2026-11-25T02:00:00Z"),
        ("M-SPREAD", "Celtics -5.5", "2026-11-25T02:30:00Z"),
    ]


def test_discover_events_maps_kalshi_team_codes_to_espn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The stored team identifiers are ESPN abbreviations (GSW -> GS)."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24GSWMIA"], ["M-ML"]),
        espn_page=_espn_page([("GS", "MIA", "2026-11-25T02:00:00Z")]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.away_team == "GS"
    assert record.home_team == "MIA"


def test_discover_events_without_espn_match_leaves_start_ts_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=_espn_page([("NY", "CHI", "2026-11-25T02:00:00Z")]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_start_ts is None
    assert record.espn_status is None  # no ESPN match -> all three fields None
    assert record.espn_end_ts is None
    assert (record.away_team, record.home_team) == ("BOS", "MIA")


def test_discover_events_with_unparseable_ticker_has_no_teams_but_keeps_markets(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """A ticker that does not encode teams yields None teams (persistence is
    skipped downstream) but the event is still discovered and subscribed."""
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-EV1"], ["M-ML"]),
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.away_team is None
    assert record.home_team is None
    assert [m.ticker for m in record.markets] == ["M-ML"]
    assert "skipping ESPN matching" in capsys.readouterr().err


def test_discover_events_espn_failure_leaves_start_ts_none_without_raising(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_urlopen(
        monkeypatch,
        _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA"], ["M-ML"]),
        espn_page=urllib.error.URLError("connection refused"),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert record.espn_start_ts is None


def test_discover_markets_matches_discover_events_exactly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The dict wrapper derives from the same scan: same events, same markets."""
    pages = _kalshi_pages(["KXNBAGAME-26NOV24BOSMIA", "KXNBAGAME-26NOV25NYKCHI"], ["M-1", "M-2"])
    _stub_urlopen(monkeypatch, pages, espn_page=_espn_page([]))
    records = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    _stub_urlopen(monkeypatch, pages, espn_page=_espn_page([]))
    discovered = nba_scanner.discover_markets(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert discovered == {
        record.event_ticker: [market.ticker for market in record.markets] for record in records
    }


# --- HIP-34: KXNFLGAME parity, shared money-line filter, event web URLs ---


def _nfl_event(ticker: str, title: str, url: str | None = None) -> dict:
    event = {"event_ticker": ticker, "series_ticker": "KXNFLGAME", "title": title}
    if url is not None:
        event["url"] = url
    return event


def _nfl_pages(events: list, market_tickers: list) -> list:
    """Events page + one single-market money-line markets page per ticker."""
    return [
        {"events": events, "cursor": ""},
        *[
            {"markets": [_market(m, "Will the X win", "2026-11-25T02:00:00Z")], "cursor": ""}
            for m in market_tickers
        ],
    ]


def test_nfl_league_config_points_at_the_nfl_series_and_scoreboard() -> None:
    assert nba_scanner.NFL_SERIES_TICKER == "KXNFLGAME"
    assert nba_scanner.NFL.series_ticker == "KXNFLGAME"
    assert nba_scanner.NFL.espn_scoreboard_url == (
        "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"
    )
    assert nba_scanner.NBA.series_ticker == nba_scanner.SERIES_TICKER
    assert nba_scanner.NBA.espn_scoreboard_url == nba_scanner.ESPN_SCOREBOARD_URL


def test_fetch_open_events_queries_the_nfl_series(monkeypatch: pytest.MonkeyPatch) -> None:
    requests = _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [{"event_ticker": "KXNFLGAME-EV1", "series_ticker": "KXNFLGAME"}],
                "cursor": "",
            }
        ],
    )
    events = nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert [e["event_ticker"] for e in events] == ["KXNFLGAME-EV1"]
    assert "series_ticker=KXNFLGAME" in requests[0].full_url


def test_nfl_espn_scoreboard_is_fetched_once_per_date_from_the_football_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: each scan issues 6 ESPN NFL scoreboard requests — today ET through
    today+5 ET, one date per request — against the football/nfl endpoint."""
    espn_requests: list = []
    _stub_urlopen(monkeypatch, [], espn_requests=espn_requests)
    assert nba_scanner.fetch_espn_games(NOW, nba_scanner.NFL) == {}
    assert len(espn_requests) == 6
    dates = []
    for request in espn_requests:
        assert request.full_url.startswith(f"{nba_scanner.ESPN_NFL_SCOREBOARD_URL}?dates=")
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(request.full_url).query)
        (value,) = query["dates"]
        dates.append(value)
    assert dates == ["20261124", "20261125", "20261126", "20261127", "20261128", "20261129"]


def test_nfl_event_matches_espn_game_on_team_pair_and_ticker_date(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: an ESPN start time attaches to an NFL event when both the
    team-abbreviation pair and the ticker date in ET match the ESPN game."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(
            [_nfl_event("KXNFLGAME-26NOV24BUFMIA", "Buffalo Bills at Miami Dolphins")],
            ["M-ML"],
        ),
        espn_page=_espn_page([("BUF", "MIA", "2026-11-25T02:00:00Z")]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.espn_start_ts == "2026-11-25T02:00:00+00:00"
    assert (record.away_team, record.home_team) == ("BUF", "MIA")


def test_nfl_kalshi_code_drift_maps_to_espn_abbreviations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The verified Kalshi->ESPN NFL drifts (JAC->JAX, WAS->WSH — observed on
    the 26 open KXNFLGAME tickers, 2026-11-27) are mapped before matching, so
    a JAC/WAS ticker still attaches its ESPN start time."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(
            [_nfl_event("KXNFLGAME-26NOV24JACWAS", "Jacksonville Jaguars at Washington")],
            ["M-ML"],
        ),
        espn_page=_espn_page([("JAX", "WSH", "2026-11-25T02:00:00Z")]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.espn_start_ts == "2026-11-25T02:00:00+00:00"
    assert (record.away_team, record.home_team) == ("JAX", "WSH")


def test_nfl_same_matchup_on_the_wrong_date_does_not_match(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC: NFL matching is date-constrained exactly like NBA — a BUF/MIA game
    on Nov 25 ET does not match the Nov 24 ticker."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(
            [_nfl_event("KXNFLGAME-26NOV24BUFMIA", "Buffalo Bills at Miami Dolphins")],
            ["M-ML"],
        ),
        espn_page=_espn_page([("BUF", "MIA", "2026-11-26T00:30:00Z")]),  # Nov 25 ET
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.espn_start_ts is None
    err = capsys.readouterr().err
    assert "no matching ESPN game" in err
    assert "KXNFLGAME-26NOV24BUFMIA" in err


# --- HIP-37: 2-3 letter NFL team codes in ticker parsing ---


@pytest.mark.parametrize(
    ("event_ticker", "expected_date", "expected_away", "expected_home"),
    [
        ("KXNFLGAME-26DEC06LACTB", date(2026, 12, 6), "LAC", "TB"),
        ("KXNFLGAME-26DEC06SFNYG", date(2026, 12, 6), "SF", "NYG"),
        ("KXNFLGAME-26NOV30CARTB", date(2026, 11, 30), "CAR", "TB"),
        ("KXNFLGAME-26DEC03KCLAR", date(2026, 12, 3), "KC", "LAR"),
        ("KXNFLGAME-26DEC06GBNO", date(2026, 12, 6), "GB", "NO"),
    ],
)
def test_nfl_ticker_with_two_letter_team_codes_parses_date_and_teams(
    event_ticker: str, expected_date: date, expected_away: str, expected_home: str
) -> None:
    """AC1/AC2: the five reported tickers parse to their game date and the
    ordered raw Kalshi away/home codes (2-3 letters each)."""
    assert nba_scanner._parse_ticker_suffix(event_ticker, nba_scanner.NFL) == (
        expected_date,
        expected_away,
        expected_home,
    )


@pytest.mark.parametrize(
    ("event_ticker", "expected_away", "expected_home"),
    [
        ("KXNFLGAME-26DEC06LACTB", "LAC", "TB"),
        ("KXNFLGAME-26DEC06SFNYG", "SF", "NYG"),
        ("KXNFLGAME-26NOV30CARTB", "CAR", "TB"),
        ("KXNFLGAME-26DEC03KCLAR", "KC", "LAR"),
        ("KXNFLGAME-26DEC06GBNO", "GB", "NO"),
    ],
)
def test_nfl_events_with_two_letter_codes_populate_teams_without_warning(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture,
    event_ticker: str,
    expected_away: str,
    expected_home: str,
) -> None:
    """AC1/AC2: the five reported events are discovered with away/home teams
    populated (persistable) and no "unparseable ticker" warning is emitted."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages([_nfl_event(event_ticker, "Away at Home")], ["M-ML"]),
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert (record.away_team, record.home_team) == (expected_away, expected_home)
    assert [m.ticker for m in record.markets] == ["M-ML"]
    assert "unparseable ticker" not in capsys.readouterr().err


def test_nfl_event_with_two_letter_codes_reaches_espn_matching(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC3: a parseable 2-3 letter-code ticker reaches the ESPN start-time
    matching step and attaches the matching game's start."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(
            [_nfl_event("KXNFLGAME-26DEC06LACTB", "Los Angeles Chargers at Tampa Bay")],
            ["M-ML"],
        ),
        espn_page=_espn_page([("LAC", "TB", "2026-12-06T18:00:00Z")]),  # 13:00 ET Dec 6
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.espn_start_ts == "2026-12-06T18:00:00+00:00"
    assert (record.away_team, record.home_team) == ("LAC", "TB")


def test_nfl_ticker_with_unresolvable_team_codes_warns_and_keeps_markets(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC6: a team segment that cannot be split into two known NFL codes logs
    an explicit warning and yields None teams (skipped for persistence
    downstream) — no exception, and the event's markets are still
    discovered."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(
            [_nfl_event("KXNFLGAME-26DEC06AABBC", "Unknown at Unknown")],
            ["M-ML"],
        ),
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.away_team is None
    assert record.home_team is None
    assert [m.ticker for m in record.markets] == ["M-ML"]
    err = capsys.readouterr().err
    assert "unparseable ticker" in err
    assert "KXNFLGAME-26DEC06AABBC" in err


def test_nfl_three_plus_three_ticker_parses_identically_to_before() -> None:
    """AC4 regression: a 3+3 NFL ticker keeps the unique-split parse."""
    assert nba_scanner._parse_ticker_suffix("KXNFLGAME-26NOV27DENPIT", nba_scanner.NFL) == (
        date(2026, 11, 27),
        "DEN",
        "PIT",
    )


# --- HIP-34: event web URL (API-provided vs constructed) ---


def test_event_url_is_the_api_provided_url_when_the_response_has_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: the API-provided URL wins whenever the Kalshi response carries a
    non-empty URL string."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [
                    _nfl_event(
                        "KXNFLGAME-26NOV24BUFMIA",
                        "Buffalo Bills at Miami Dolphins",
                        url="https://kalshi.com/markets/kxnflgame/api-provided",
                    )
                ],
                "cursor": "",
            },
            {
                "markets": [_market("M-ML", "Will the Buffalo Bills win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.url == "https://kalshi.com/markets/kxnflgame/api-provided"


@pytest.mark.parametrize(
    ("league", "event_ticker", "expected_url"),
    [
        (
            nba_scanner.NBA,
            "KXNBAGAME-26NOV24BOSMIA",
            "https://kalshi.com/markets/kxnbagame/kxnbagame-26nov24bosmia",
        ),
        (
            nba_scanner.NFL,
            "KXNFLGAME-26NOV24BUFMIA",
            "https://kalshi.com/markets/kxnflgame/kxnflgame-26nov24bufmia",
        ),
    ],
    ids=["nba", "nfl"],
)
def test_event_url_falls_back_to_the_constructed_kalshi_url(
    monkeypatch: pytest.MonkeyPatch, league, event_ticker: str, expected_url: str
) -> None:
    """AC: with no API-provided URL, every event still gets a non-null URL
    under https://kalshi.com/markets/<series lowercased>/<event ticker
    lowercased> — for both leagues."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [{"event_ticker": event_ticker, "series_ticker": league.series_ticker}],
                "cursor": "",
            },
            {"markets": [_market("M-ML", "Will the X win", "2026-11-25T02:00:00Z")], "cursor": ""},
        ],
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, league)
    assert record.url == expected_url


def test_event_url_falls_back_when_the_api_url_is_an_empty_string(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An empty-string URL is not "API-provided": the constructed URL is used
    so the persisted column is never an empty string."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [_nfl_event("KXNFLGAME-26NOV24BUFMIA", "Bills at Dolphins", url="")],
                "cursor": "",
            },
            {
                "markets": [_market("M-ML", "Will the Buffalo Bills win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.url == "https://kalshi.com/markets/kxnflgame/kxnflgame-26nov24bufmia"


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://kalshi.com/x",
        "javascript:alert(1)",
        "ftp://x",
        "https://evil.example.com/markets/kxnflgame",
        "https://kalshi.com.evil.example.com/x",
    ],
    ids=["http", "javascript", "ftp", "foreign-host", "lookalike-host"],
)
def test_event_url_rejects_non_https_or_foreign_host_api_urls(
    monkeypatch: pytest.MonkeyPatch, bad_url: str
) -> None:
    """An API-provided URL that is not https on a kalshi.com host is rejected
    at the writer: the constructed https kalshi.com URL is persisted instead,
    so no future consumer of ``kalshi_events.url`` can render a javascript:/
    http: value or an arbitrary phishing URL planted by a malformed upstream
    response."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [_nfl_event("KXNFLGAME-26NOV24BUFMIA", "Bills at Dolphins", url=bad_url)],
                "cursor": "",
            },
            {
                "markets": [_market("M-ML", "Will the Buffalo Bills win", "2026-11-25T02:00:00Z")],
                "cursor": "",
            },
        ],
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert record.url == "https://kalshi.com/markets/kxnflgame/kxnflgame-26nov24bufmia"


# --- HIP-36: market-type agnostic discovery ---


def test_event_with_only_spread_and_total_markets_is_discovered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: an NBA event whose markets are all non-money-line (spread/total
    only) passes discovery — no market-type filter remains, so the event is
    returned with both markets attached."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [_event("KXNBAGAME-26NOV24BOSMIA", "Boston Celtics at Miami Heat")],
                "cursor": "",
            },
            {
                "markets": [
                    _market("M-TOTAL", "Celtics total points over 220.5", "2026-11-25T02:00:00Z"),
                    _market("M-SPREAD", "Celtics -5.5", "2026-11-25T02:00:00Z"),
                ],
                "cursor": "",
            },
        ],
        espn_page=_espn_page([]),
    )
    records = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert len(records) == 1
    (record,) = records
    assert record.event_ticker == "KXNBAGAME-26NOV24BOSMIA"
    assert [market.ticker for market in record.markets] == ["M-TOTAL", "M-SPREAD"]


def test_nfl_event_with_only_a_spread_market_is_discovered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: KXNFLGAME events are discovered regardless of market type — an NFL
    event with a spread-only markets page yields an EventRecord."""
    _stub_urlopen(
        monkeypatch,
        [
            {"events": [_nfl_event("KXNFLGAME-26NOV24BUFMIA", "Bills at Dolphins")], "cursor": ""},
            {"markets": [_market("M-SPREAD", "Bills -3.5", "2026-11-25T02:00:00Z")], "cursor": ""},
        ],
        espn_page=_espn_page([]),
    )
    records = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert len(records) == 1
    (record,) = records
    assert record.event_ticker == "KXNFLGAME-26NOV24BUFMIA"
    assert [market.ticker for market in record.markets] == ["M-SPREAD"]


def test_mixed_market_event_is_discovered_with_all_markets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression: an event mixing a money-line market with spread/total
    markets is still ingested with every one of its markets attached."""
    _stub_urlopen(
        monkeypatch,
        [
            {"events": [_event("KXNBAGAME-26NOV24BOSMIA", "Celtics at Heat")], "cursor": ""},
            {
                "markets": [
                    _market("M-ML", "Will the Celtics win", "2026-11-25T02:00:00Z"),
                    _market("M-TOTAL", "Celtics total points over 220.5", "2026-11-25T02:00:00Z"),
                ],
                "cursor": "",
            },
        ],
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM)
    assert [m.ticker for m in record.markets] == ["M-ML", "M-TOTAL"]


# --- fetch_market / winning_side_from_result (HIP-40 result polling) ---


def test_fetch_market_requests_the_single_market_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    market = {"ticker": "M-ML", "status": "settled", "result": "yes"}
    requests = _stub_urlopen(monkeypatch, [{"market": market}])
    fetched = nba_scanner.fetch_market(REST, "M-ML", API_KEY_ID, PRIVATE_KEY_PEM)
    assert fetched == market
    assert requests[0].full_url == f"{REST}/markets/M-ML"


def test_fetch_market_malformed_payload_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_urlopen(monkeypatch, [{"unexpected": "shape"}])
    with pytest.raises(nba_scanner.EventMarketsError, match="M-ML"):
        nba_scanner.fetch_market(REST, "M-ML", API_KEY_ID, PRIVATE_KEY_PEM)


@pytest.mark.parametrize("status", ["settled", "determined", "finalized"])
def test_winning_side_maps_yes_and_no_results(status: str) -> None:
    """AC: a settled market's yes/no result maps to YES/NO."""
    assert nba_scanner.winning_side_from_result({"status": status, "result": "yes"}) == "YES"
    assert nba_scanner.winning_side_from_result({"status": status, "result": "no"}) == "NO"


@pytest.mark.parametrize("result", ["", None, "scalar", 0.5])
def test_winning_side_maps_void_or_scalar_settlement_to_void(result) -> None:
    """AC: a settled market with an empty/absent/non-yes-no (scalar) result
    is a void settlement -> VOID."""
    market = {"status": "settled"}
    if result is not None:
        market["result"] = result
    assert nba_scanner.winning_side_from_result(market) == "VOID"


@pytest.mark.parametrize(
    "market",
    [
        {"status": "open", "result": ""},
        {"status": "closed"},  # trading ended, settlement not yet reported
        {"result": "yes"},  # no status at all: never guess from a bare result
    ],
    ids=["open", "closed", "status-missing"],
)
def test_winning_side_returns_none_until_settled(market: dict) -> None:
    """AC: no settlement yet -> None (keep polling); a bare result field on an
    unsettled market is never trusted."""
    assert nba_scanner.winning_side_from_result(market) is None


# --- classify_league: the league column's classifier (HIP-63) ---


@pytest.mark.parametrize(
    ("event_ticker", "expected"),
    [
        ("KXNBAGAME-26NOV30BOSMIA", "NBA"),
        ("KXNFLGAME-26NOV30CARTB", "NFL"),
        ("KXNCAAFGAME-26DEC05TEXUGA", "CFB"),
        ("KXMLBGAME-26NOV30NYYBOS", None),  # unknown series
        ("KXNBAGAME", None),  # bare series, no dash: matches neither
        ("KXNBAGAMEX-26NOV30BOSMIA", None),  # longer prefix is not the series
    ],
)
def test_classify_league_matches_the_series_prefix_rule(
    event_ticker: str, expected: str | None
) -> None:
    """AC: league is derived from the event ticker exactly as the old
    ``LIKE 'KXNBAGAME-%'`` / ``LIKE 'KXNFLGAME-%'`` rule did — a dash after
    the series is required, anything else is NULL."""
    assert nba_scanner.classify_league(event_ticker) == expected


# --- HIP-88: college football (KXNCAAFGAME) ---


def _cfb_event(ticker: str, title: str, url: str | None = None) -> dict:
    event = {"event_ticker": ticker, "series_ticker": "KXNCAAFGAME", "title": title}
    if url is not None:
        event["url"] = url
    return event


def test_cfb_league_config_points_at_the_ncaaf_series_and_scoreboard() -> None:
    assert nba_scanner.NCAAF_SERIES_TICKER == "KXNCAAFGAME"
    assert nba_scanner.CFB.series_ticker == "KXNCAAFGAME"
    assert nba_scanner.CFB.espn_scoreboard_url == (
        "https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard"
    )


@pytest.mark.parametrize(
    ("event_ticker", "expected"),
    [
        ("KXNCAAFGAME-26DEC05TEXUGA", (date(2026, 12, 5), "TEX", "UGA")),
        ("KXNCAAFGAME-26DEC05NAUSDAK", (date(2026, 12, 5), "NAU", "SDAK")),  # 3+4
        ("KXNCAAFGAME-26DEC12NAVYARMY", (date(2026, 12, 12), "NAVY", "ARMY")),  # 4+4
        ("KXNCAAFGAME-26DEC05AAMUPV", (date(2026, 12, 5), "AAMU", "PV")),  # 4+2
        ("KXNCAAFGAME-26DEC04LTGASO", (date(2026, 12, 4), "LT", "GASO")),  # 2+4
    ],
)
def test_cfb_ticker_splits_into_the_unique_known_code_pair(
    event_ticker: str, expected: tuple[date, str, str]
) -> None:
    """AC: CFB team codes are variable-length (2-4 letters), so the ticker
    team segment splits against the verified known-code set — every shape in
    the open KXNCAAFGAME tickers (verified 2026-12-01) parses."""
    assert nba_scanner._parse_ticker_suffix(event_ticker, nba_scanner.CFB) == expected


def test_cfb_ticker_with_unknown_team_codes_returns_none() -> None:
    """Codes outside the verified set are never guessed: the parse returns
    None and the event is skipped for persistence (with a warning), exactly
    like the NFL unknown-code path."""
    assert nba_scanner._parse_ticker_suffix("KXNCAAFGAME-26DEC05ZZZZZZ", nba_scanner.CFB) is None


@pytest.mark.parametrize(
    ("event_ticker", "espn_pair"),
    [
        # Kalshi -> ESPN drift verified 2026-12-01 against the ESPN
        # college-football scoreboard: IND -> IU, BSU -> BOIS, JVST -> JXST.
        ("KXNCAAFGAME-26DEC05INDUCLA", frozenset({"IU", "UCLA"})),
        ("KXNCAAFGAME-26DEC04SDSUBSU", frozenset({"SDSU", "BOIS"})),
        ("KXNCAAFGAME-26DEC04JVSTLIB", frozenset({"JXST", "LIB"})),
        ("KXNCAAFGAME-26DEC05TEXUGA", frozenset({"TEX", "UGA"})),  # identity
    ],
)
def test_cfb_kalshi_codes_map_to_espn_abbreviations(
    event_ticker: str, espn_pair: frozenset
) -> None:
    """AC: the drift map feeds ESPN matching — a CFB ticker whose Kalshi
    codes differ from ESPN's still matches the right game."""
    matchup = nba_scanner._kalshi_matchup(event_ticker, nba_scanner.CFB)
    assert matchup is not None
    assert matchup[1] == espn_pair


def test_in_progress_cfb_game_attaches_period_clock_and_score(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a live CFB game attaches period, time remaining, and home/away
    scores from the ESPN college-football scoreboard — the same live-state
    contract as NBA/NFL."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(  # same page shape; only the series ticker differs
            [_cfb_event("KXNCAAFGAME-26DEC05TEXUGA", "Texas vs Georgia")],
            ["M-ML"],
        ),
        espn_page=_espn_page(
            [
                (
                    "TEX",
                    "UGA",
                    "2026-12-05T21:00:00Z",
                    "STATUS_IN_PROGRESS",
                    False,
                    None,
                    {"period": 3, "displayClock": "4:12", "scores": ("17", "24")},
                )
            ]
        ),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.CFB)
    assert record.away_team == "TEX"
    assert record.home_team == "UGA"
    assert record.espn_status == "STATUS_IN_PROGRESS"
    assert record.espn_period == 3
    assert record.espn_time_remaining == "4:12"
    assert record.espn_away_score == 17
    assert record.espn_home_score == 24


def test_cfb_event_url_falls_back_to_the_constructed_kalshi_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC: a CFB event with no API-provided URL still gets the constructed
    kalshi.com URL under the lowercased KXNCAAFGAME series."""
    _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [_cfb_event("KXNCAAFGAME-26DEC05TEXUGA", "Texas vs Georgia")],
                "cursor": "",
            },
            {"markets": [_market("M-ML", "Will the X win", "2026-12-05T02:00:00Z")], "cursor": ""},
        ],
        espn_page=_espn_page([]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.CFB)
    assert record.url == "https://kalshi.com/markets/kxncaafgame/kxncaafgame-26dec05texuga"


# --- HIP-95: FCS scoreboard fetch (ESPN groups=81) alongside the default ---

# The nine 2026-12-05 KXNCAAFGAME events from the report, with the away/home
# ESPN abbreviations and start times verified live against the ESPN FCS
# scoreboard (groups=81, dates=20261205) on 2026-12-02. Kalshi -> ESPN drift:
# PEAY -> APSU (Austin Peay), TARL -> TAR (Tarleton); all other codes match.
_FCS_NINE = [
    ("KXNCAAFGAME-26DEC05TNTCYSU", "TNTC", "YSU", "2026-12-05T17:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05UNDMER", "UND", "MER", "2026-12-05T17:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05AAMUPV", "AAMU", "PV", "2026-12-05T19:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05LEHSFA", "LEH", "SFA", "2026-12-05T19:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05PEAYLAM", "APSU", "LAM", "2026-12-05T19:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05HARVMTST", "HARV", "MTST", "2026-12-05T20:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05WEBSDST", "WEB", "SDST", "2026-12-05T20:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05MONTTARL", "MONT", "TAR", "2026-12-05T21:00:00+00:00"),
    ("KXNCAAFGAME-26DEC05NAUSDAK", "NAU", "SDAK", "2026-12-06T03:00:00+00:00"),  # 22:00 ET Dec 5
]


def _cfb_two_scoreboard_pages(fcs_games: list) -> list:
    """12 ESPN pages in CFB request order — per ET date, the default
    scoreboard page then the FCS (groups=81) page. The stub serves pages in
    request order without matching the ``dates=`` param; matching is by each
    entry's own start date, so all FCS games ride on the first FCS page.
    """
    pages = []
    for i in range(6):
        pages.append(_espn_page([]))  # default scoreboard
        pages.append(_espn_page(fcs_games if i == 0 else []))
    return pages


def test_cfb_scan_matches_all_nine_fcs_events_against_both_scoreboards(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC1: one CFB scan run matches all nine reported 2026-12-05 KXNCAAFGAME
    events against the merged default + FCS (groups=81) ESPN scoreboards —
    every event gets a non-null espn_start_ts, the correct ordered away/home
    teams, and no "no matching ESPN game" warning."""
    events = [_cfb_event(ticker, "Away at Home") for ticker, *_ in _FCS_NINE]
    market_tickers = [f"M-{i}" for i in range(len(_FCS_NINE))]
    _stub_urlopen(
        monkeypatch,
        _nfl_pages(events, market_tickers),  # same page shape; only the series differs
        espn_page=_cfb_two_scoreboard_pages(
            [(away, home, start) for _, away, home, start in _FCS_NINE]
        ),
    )
    _capture_sleep(monkeypatch)
    records = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.CFB)
    assert len(records) == 9
    by_ticker = {record.event_ticker: record for record in records}
    for ticker, away, home, start in _FCS_NINE:
        record = by_ticker[ticker]
        assert record.espn_start_ts == start, ticker
        assert (record.away_team, record.home_team) == (away, home), ticker
    assert "no matching ESPN game" not in capsys.readouterr().err


@pytest.mark.parametrize(
    ("event_ticker", "away", "home"),
    [
        ("KXNFLGAME-26DEC06NOCAR", "NO", "CAR"),
        ("KXNFLGAME-26DEC06DENNYJ", "DEN", "NYJ"),
        ("KXNFLGAME-26DEC06LACLV", "LAC", "LV"),
        ("KXNFLGAME-26DEC06TENDET", "TEN", "DET"),
    ],
)
def test_nfl_multi_code_tickers_resolve_away_home_and_match_espn(
    monkeypatch: pytest.MonkeyPatch, event_ticker: str, away: str, home: str
) -> None:
    """AC3: multi-code concatenated NFL tickers (2+3, 3+3, 3+2 shapes)
    resolve to the correct ordered away/home teams and match a stubbed NFL
    scoreboard game end to end."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages([_nfl_event(event_ticker, "Away at Home")], ["M-ML"]),
        espn_page=_espn_page([(away, home, "2026-12-06T18:00:00Z")]),
    )
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.NFL)
    assert (record.away_team, record.home_team) == (away, home)
    assert record.espn_start_ts == "2026-12-06T18:00:00+00:00"


@pytest.mark.parametrize(
    ("event_ticker", "away", "home", "start"),
    [
        ("KXNCAAFGAME-26DEC05HARVMTST", "HARV", "MTST", "2026-12-05T20:00:00+00:00"),
        ("KXNCAAFGAME-26DEC05NAUSDAK", "NAU", "SDAK", "2026-12-06T03:00:00+00:00"),
    ],
)
def test_fcs_ticker_shapes_resolve_away_home_against_the_stubbed_fcs_page(
    monkeypatch: pytest.MonkeyPatch, event_ticker: str, away: str, home: str, start: str
) -> None:
    """AC3: the FCS ticker shapes that previously warned resolve to the
    correct ordered away/home teams and match a game served on the stubbed
    FCS (groups=81) page."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages([_cfb_event(event_ticker, "Away at Home")], ["M-ML"]),
        espn_page=_cfb_two_scoreboard_pages([(away, home, start)]),
    )
    _capture_sleep(monkeypatch)
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.CFB)
    assert (record.away_team, record.home_team) == (away, home)
    assert record.espn_start_ts == start


@pytest.mark.parametrize(
    ("event_ticker", "espn_pair"),
    [
        # Kalshi -> ESPN FCS drift verified 2026-12-02 against the ESPN FCS
        # scoreboard (groups=81, dates=20261205): PEAY -> APSU, TARL -> TAR.
        ("KXNCAAFGAME-26DEC05PEAYLAM", frozenset({"APSU", "LAM"})),
        ("KXNCAAFGAME-26DEC05MONTTARL", frozenset({"MONT", "TAR"})),
    ],
)
def test_cfb_fcs_kalshi_codes_map_to_espn_abbreviations(
    event_ticker: str, espn_pair: frozenset
) -> None:
    """AC3: the FCS drift map feeds ESPN matching — a CFB ticker whose Kalshi
    code differs from ESPN's FCS abbreviation still matches the right game."""
    matchup = nba_scanner._kalshi_matchup(event_ticker, nba_scanner.CFB)
    assert matchup is not None
    assert matchup[1] == espn_pair


def test_cfb_scan_fetches_the_fcs_scoreboard_alongside_the_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC1: a CFB scan issues, per ET date, the default college-football
    scoreboard request plus the FCS (groups=81) request — 12 requests over
    the 6-day window, each carrying exactly one ``dates=`` value."""
    espn_requests: list = []
    _stub_urlopen(monkeypatch, [], espn_requests=espn_requests)
    assert nba_scanner.fetch_espn_games(NOW, nba_scanner.CFB) == {}
    assert len(espn_requests) == 12
    default_urls = [
        r.full_url
        for r in espn_requests
        if r.full_url.startswith(f"{nba_scanner.ESPN_NCAAF_SCOREBOARD_URL}?dates=")
    ]
    fcs_urls = [
        r.full_url
        for r in espn_requests
        if r.full_url.startswith(f"{nba_scanner.ESPN_NCAAF_FCS_SCOREBOARD_URL}&dates=")
    ]
    assert len(default_urls) == 6
    assert len(fcs_urls) == 6
    assert "groups=81" in nba_scanner.ESPN_NCAAF_FCS_SCOREBOARD_URL
    for request in espn_requests:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(request.full_url).query)
        (value,) = query["dates"]
        assert len(value) == 8 and value.isdigit()


def test_nba_and_nfl_scans_issue_no_extra_scoreboard_requests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The FCS fetch is CFB-only: NBA and NFL scans still issue exactly one
    scoreboard request per ET date."""
    for league in (nba_scanner.NBA, nba_scanner.NFL):
        espn_requests: list = []
        _stub_urlopen(monkeypatch, [], espn_requests=espn_requests)
        nba_scanner.fetch_espn_games(NOW, league)
        assert len(espn_requests) == 6
        assert all("groups=" not in r.full_url for r in espn_requests)


def test_cfb_event_with_no_counterpart_on_either_scoreboard_still_warns(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture
) -> None:
    """AC4: the "no matching ESPN game" warning is retained — a CFB event
    absent from both the default and the FCS scoreboard still warns and
    keeps espn_start_ts None."""
    _stub_urlopen(
        monkeypatch,
        _nfl_pages([_cfb_event("KXNCAAFGAME-26DEC05TEXUGA", "Texas vs Georgia")], ["M-ML"]),
        espn_page=_cfb_two_scoreboard_pages([]),
    )
    _capture_sleep(monkeypatch)
    (record,) = nba_scanner.discover_events(REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.CFB)
    assert record.espn_start_ts is None
    assert "no matching ESPN game for Kalshi event KXNCAAFGAME-26DEC05TEXUGA" in (
        capsys.readouterr().err
    )


# --- HIP-106: earnings events (KXEARNINGSMENTION, per-company series) ---


def _earnings_event(ticker: str, title: str) -> dict:
    return {"event_ticker": ticker, "series_ticker": ticker.rsplit("-", 1)[0], "title": title}


def _earnings_pages(events: list, market_tickers: list) -> list:
    """Events page + one markets page per event (all markets of the event)."""
    return [
        {"events": events, "cursor": ""},
        *[
            {
                "markets": [
                    _market(m, "What will they say: " + m, "2027-05-25T22:00:00Z")
                    for m in market_tickers
                ],
                "cursor": "",
            }
            for _ in events
        ],
    ]


def test_earnings_league_config_has_no_espn_enrichment() -> None:
    assert nba_scanner.EARNINGS_SERIES_TICKER == "KXEARNINGSMENTION"
    assert nba_scanner.EARNINGS.series_ticker == "KXEARNINGSMENTION"
    assert nba_scanner.EARNINGS.espn_enrichment is False
    assert nba_scanner.EARNINGS.series_per_company is True
    # The sports leagues keep ESPN enrichment and single-series fetches.
    for league in (nba_scanner.NBA, nba_scanner.NFL, nba_scanner.CFB):
        assert league.espn_enrichment is True
        assert league.series_per_company is False


def test_classify_league_matches_earnings_prefix() -> None:
    """AC1: the earnings branch matches the bare prefix (no dash) — earnings
    series are per company, so the company code follows the prefix."""
    assert nba_scanner.classify_league("KXEARNINGSMENTIONNVDA-27FEB24") == "EARNINGS"
    assert nba_scanner.classify_league("KXEARNINGSMENTIONJPM-27JAN14") == "EARNINGS"
    # The typo'd lookalike series and the KXMENTIONEARN* family are not the
    # prefix; neither is a bare prefix with nothing after it excluded.
    assert nba_scanner.classify_league("KXEARNIGNSMENTIONJPM-26JAN15") is None
    assert nba_scanner.classify_league("KXMENTIONEARNM-26JAN15") is None


@pytest.mark.parametrize(
    ("event_ticker", "expected"),
    [
        # Shapes verified 2026-12-04 against the public Kalshi API.
        ("KXEARNINGSMENTIONNVDA-27FEB24", (date(2027, 2, 24), "NVDA")),
        ("KXEARNINGSMENTIONJPM-27JAN14", (date(2027, 1, 14), "JPM")),
        ("KXEARNINGSMENTIONDOLLARGENERAL-27JAN15", (date(2027, 1, 15), "DOLLARGENERAL")),
        ("KXEARNINGSMENTIONH20-27MAR01", (date(2027, 3, 1), "H20")),  # alnum company
        ("KXEARNINGSMENTIONNVDA-27FOO24", None),  # bad month
        ("KXEARNINGSMENTIONNVDA-27FEB30", None),  # impossible day
        ("KXEARNINGSMENTIONNVDA", None),  # no date segment
        ("KXEARNINGSMENTION-27FEB24", None),  # no company
        ("KXEARNINGSMENTIONNVDA-27FEB2", None),  # short day
        ("KXNBAGAME-26NOV24BOSMIA", None),  # not an earnings ticker
        (None, None),
    ],
)
def test_parse_earnings_suffix(event_ticker, expected) -> None:
    """AC1/AC3: the earnings ticker parses to (event date, company); anything
    else is None — never a guessed date or company."""
    assert nba_scanner._parse_earnings_suffix(event_ticker) == expected


def test_earnings_open_events_fetch_omits_the_series_filter_and_keeps_prefix_matches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC1: earnings series are per company, so the fetch paginates ALL open
    events (no series_ticker param) and keeps only prefix matches."""
    requests = _stub_urlopen(
        monkeypatch,
        [
            {
                "events": [
                    _earnings_event("KXEARNINGSMENTIONNVDA-27FEB24", "NVIDIA earnings"),
                    _event("KXNBAGAME-26NOV24BOSMIA", "Celtics at Heat"),
                    _earnings_event("KXEARNINGSMENTIONJPM-27JAN14", "JPMorgan earnings"),
                ],
                "cursor": "",
            }
        ],
    )
    events = nba_scanner.fetch_open_events(REST, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.EARNINGS)
    assert [e["event_ticker"] for e in events] == [
        "KXEARNINGSMENTIONNVDA-27FEB24",
        "KXEARNINGSMENTIONJPM-27JAN14",
    ]
    assert "series_ticker=" not in requests[0].full_url
    assert "status=open" in requests[0].full_url


def test_earnings_discovery_parses_date_and_company_without_any_espn_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC1/AC3: earnings discovery fills event_date/company_ticker, leaves
    away/home and every ESPN field None, and issues ZERO ESPN requests."""
    espn_requests: list = []
    _stub_urlopen(
        monkeypatch,
        _earnings_pages(
            [_earnings_event("KXEARNINGSMENTIONNVDA-27FEB24", "What will NVIDIA say?")],
            ["KXEARNINGSMENTIONNVDA-27FEB24-TSMC", "KXEARNINGSMENTIONNVDA-27FEB24-ELON"],
        ),
        espn_requests=espn_requests,
    )
    (record,) = nba_scanner.discover_events(
        REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.EARNINGS
    )
    assert record.event_date == "2027-02-24"
    assert record.company_ticker == "NVDA"
    assert record.away_team is None
    assert record.home_team is None
    assert record.espn_start_ts is None
    assert record.espn_status is None
    assert record.espn_end_ts is None
    assert [m.ticker for m in record.markets] == [
        "KXEARNINGSMENTIONNVDA-27FEB24-TSMC",
        "KXEARNINGSMENTIONNVDA-27FEB24-ELON",
    ]
    assert espn_requests == []  # no ESPN lookup, ever
    # The kalshi.com fallback URL is built from the earnings prefix.
    assert record.url == (
        "https://kalshi.com/markets/kxearningsmention/kxearningsmentionnvda-27feb24"
    )


def test_earnings_event_with_an_unparseable_ticker_still_discovers_its_markets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An earnings ticker that does not encode a date leaves event_date and
    company_ticker None (persistence is skipped downstream) but the event is
    still discovered and its markets ingested."""
    _stub_urlopen(
        monkeypatch,
        _earnings_pages(
            [_earnings_event("KXEARNINGSMENTIONNVDA-SPECIAL", "Odd one out")],
            ["KXEARNINGSMENTIONNVDA-SPECIAL-XYZ"],
        ),
    )
    (record,) = nba_scanner.discover_events(
        REST, NOW, API_KEY_ID, PRIVATE_KEY_PEM, nba_scanner.EARNINGS
    )
    assert record.event_date is None
    assert record.company_ticker is None
    assert [m.ticker for m in record.markets] == ["KXEARNINGSMENTIONNVDA-SPECIAL-XYZ"]
