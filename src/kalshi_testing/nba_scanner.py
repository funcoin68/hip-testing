"""Discovery of Kalshi markets (NBA, NFL, college football, earnings) via the Kalshi demo REST API.

Pure, socket-free logic shared by the WebSocket server: paginated event and
market fetches and per-event qualification (every open event with at least
one well-formed market qualifies, regardless of market type), run once per
league (see ``LeagueConfig``). Every REST request is signed
with the Kalshi API key (see ``kalshi_testing.auth``); missing or rejected
credentials abort the scan — there is no unsigned fallback.

Kalshi REST requests that hit HTTP 429 (rate limit) are retried with
exponential backoff capped at ``RETRY_MAX_WAIT``; exhausting retries on one
event's markets fetch skips that event (logged, scan continues), while any
other HTTP error fails fast.

After discovery, an enrichment pass fetches the league's public ESPN
scoreboard and logs each qualifying Kalshi event's scheduled start time next
to its ticker (or a warning when no ESPN game matches, or when the ESPN fetch
fails). The enrichment also attaches the game's ESPN status and end time to
the event record for persistence; it never changes which markets are
ingested.
"""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from kalshi_testing.auth import KalshiAuthError as _SigningAuthError
from kalshi_testing.auth import kalshi_auth_headers

# Kalshi series ticker for NBA game events.
SERIES_TICKER = "KXNBAGAME"
# Kalshi series ticker for NFL game events.
NFL_SERIES_TICKER = "KXNFLGAME"
# Kalshi series ticker for college football (NCAAF) game events.
NCAAF_SERIES_TICKER = "KXNCAAFGAME"
# Ticker prefix for earnings-call mention events (HIP-106). Earnings series
# are per company — the company code follows the prefix directly, e.g.
# KXEARNINGSMENTIONNVDA — so this is a prefix, not one series ticker.
# Verified 2026-12-04 against the public Kalshi API: open events look like
# KXEARNINGSMENTIONNVDA-27FEB24 (<prefix><COMPANY>-<YYMMM><DD>).
EARNINGS_SERIES_TICKER = "KXEARNINGSMENTION"
# ESPN's public, unsigned NBA scoreboard endpoint (log-only start-time
# enrichment; never used to decide which markets are ingested).
ESPN_SCOREBOARD_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard"
# ESPN's public, unsigned NFL scoreboard endpoint (same log-only role).
ESPN_NFL_SCOREBOARD_URL = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard"
# ESPN's public, unsigned college-football scoreboard endpoint (same log-only
# role).
ESPN_NCAAF_SCOREBOARD_URL = (
    "https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard"
)
# ESPN's FCS scoreboard (group 81, verified live 2026-12-02: groups=80 is the
# FBS slate, groups=81 returns the FCS games the default endpoint omits).
# Fetched alongside the default CFB scoreboard and merged — FCS matchups
# (e.g. the FCS playoff first round) never appear on the default scoreboard.
ESPN_NCAAF_FCS_SCOREBOARD_URL = (
    "https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=81"
)
# Re-scan cadence: every 4 hours, measured from the end of the previous scan.
RESCAN_SECONDS = 4 * 3600
# Defensive ceiling on paginated fetches: a perpetual non-empty cursor would
# otherwise loop until process kill and stall the 4-hour re-scan schedule.
MAX_PAGES = 100
# HTTP 429 (rate limit) retry policy: exponential backoff starting at the
# initial wait, doubling per attempt, capped at the max wait.
RETRY_INITIAL_WAIT = 1.0
RETRY_BACKOFF_FACTOR = 2.0
RETRY_MAX_WAIT = 30.0
MAX_RETRIES = 3
# Politeness delay between consecutive ESPN scoreboard requests (one per ET
# date); it is pacing, not a retry backoff.
ESPN_REQUEST_DELAY = 0.4
# One ET scoreboard request per day, today through today+5 inclusive.
ESPN_LOOKAHEAD_DAYS = 6
# ESPN status name for a game that has not started; live game state is
# attached only once the status moves past it.
_STATUS_SCHEDULED = "STATUS_SCHEDULED"

_EASTERN = ZoneInfo("America/New_York")

# Kalshi team code -> ESPN abbreviation, for the handful of teams whose
# public codes differ (identity for every other team).
_KALSHI_TO_ESPN = {
    "GSW": "GS",
    "NOP": "NO",
    "NYK": "NY",
    "SAS": "SA",
    "UTA": "UTAH",
    "WAS": "WSH",
}
# NFL override map: Kalshi -> ESPN code drift verified 2026-11-27 against the
# 26 open KXNFLGAME event tickers on the public Kalshi API — JAC (Jaguars)
# and WAS (Commanders) are the only drifts; every other code matches ESPN.
_KALSHI_TO_ESPN_NFL = {
    "JAC": "JAX",
    "WAS": "WSH",
}
# CFB override map: Kalshi -> ESPN code drift verified 2026-12-01 against the
# 20 open KXNCAAFGAME event tickers on the public Kalshi API crossed with the
# ESPN college-football scoreboard — IND (Indiana), BSU (Boise State), and
# JVST (Jacksonville State) are the only FBS drifts; every other FBS code
# matches ESPN. FCS drifts (PEAY -> APSU, TARL -> TAR) verified 2026-12-02
# against the ESPN FCS scoreboard (groups=81, dates=20261205) — the nine
# 2026-12-05 FCS games' remaining codes match ESPN identically. Identity
# mapping stays the harmless default for any other code.
_KALSHI_TO_ESPN_NCAAF = {
    "BSU": "BOIS",
    "IND": "IU",
    "JVST": "JXST",
    "PEAY": "APSU",
    "TARL": "TAR",
}

# The 32 Kalshi NFL team codes (pre-ESPN-mapping, hence JAC/WAS). NFL codes
# are 2-3 letters, so the ticker team segment is split against this set —
# see ``_parse_ticker_suffix``.
_NFL_TEAM_CODES = frozenset(
    {
        "ARI",
        "ATL",
        "BAL",
        "BUF",
        "CAR",
        "CHI",
        "CIN",
        "CLE",
        "DAL",
        "DEN",
        "DET",
        "GB",
        "HOU",
        "IND",
        "JAC",
        "KC",
        "LAC",
        "LAR",
        "LV",
        "MIA",
        "MIN",
        "NE",
        "NO",
        "NYG",
        "NYJ",
        "PHI",
        "PIT",
        "SEA",
        "SF",
        "TB",
        "TEN",
        "WAS",
    }
)

# The 40 Kalshi CFB team codes from the 20 open KXNCAAFGAME event tickers,
# verified 2026-12-01 against the public Kalshi API (pre-ESPN-mapping, hence
# IND/BSU/JVST). CFB codes are variable-length (2-4 letters — PV and LT up to
# NAVY and SDST), so the ticker team segment is split against this set — see
# ``_parse_ticker_suffix``. A game whose codes are not yet in the set (a new
# week brings new teams) parses to ``None`` and is skipped for persistence
# with a visible warning, never guessed.
_NCAAF_TEAM_CODES = frozenset(
    {
        "AAMU",
        "ARMY",
        "BSU",
        "BUFF",
        "GASO",
        "HARV",
        "IND",
        "JVST",
        "LAM",
        "LEH",
        "LIB",
        "LT",
        "MER",
        "MIA",
        "MONT",
        "MTST",
        "NAU",
        "NAVY",
        "NDSU",
        "PEAY",
        "PV",
        "SDAK",
        "SDST",
        "SDSU",
        "SFA",
        "TARL",
        "TEX",
        "TNTC",
        "TOL",
        "TTU",
        "UCLA",
        "UGA",
        "UND",
        "UNM",
        "UNT",
        "UTAH",
        "UTSA",
        "WAKE",
        "WEB",
        "YSU",
    }
)


@dataclass(frozen=True)
class LeagueConfig:
    """Everything a scan needs to run one league end to end: the Kalshi
    series ticker, the ESPN scoreboard endpoint, the Kalshi -> ESPN
    team-code override map (identity for codes not listed), the known
    team codes used to split the ticker's team segment (``None`` = legacy
    fixed 3+3 split, e.g. NBA), and any extra ESPN scoreboard URLs fetched
    and merged alongside the primary one (CFB only: the FCS scoreboard).

    ``espn_enrichment=False`` (earnings) disables the ESPN enrichment pass
    entirely — no ESPN request is ever made for the league, and the ticker
    parses to (event date, company) instead of away/home teams.
    ``series_per_company=True`` (earnings) means ``series_ticker`` is a
    ticker PREFIX shared by many per-company series, so the open-events
    fetch paginates every open event and keeps the prefix matches instead
    of filtering server-side on one series."""

    name: str  # short label for log lines ("NBA" / "NFL" / "CFB" / "EARNINGS")
    series_ticker: str
    espn_scoreboard_url: str
    kalshi_to_espn: dict[str, str]
    team_codes: frozenset[str] | None = None
    espn_extra_scoreboard_urls: tuple[str, ...] = ()
    espn_enrichment: bool = True
    series_per_company: bool = False


NBA = LeagueConfig(
    name="NBA",
    series_ticker=SERIES_TICKER,
    espn_scoreboard_url=ESPN_SCOREBOARD_URL,
    kalshi_to_espn=_KALSHI_TO_ESPN,
)
NFL = LeagueConfig(
    name="NFL",
    series_ticker=NFL_SERIES_TICKER,
    espn_scoreboard_url=ESPN_NFL_SCOREBOARD_URL,
    kalshi_to_espn=_KALSHI_TO_ESPN_NFL,
    team_codes=_NFL_TEAM_CODES,
)
CFB = LeagueConfig(
    name="CFB",
    series_ticker=NCAAF_SERIES_TICKER,
    espn_scoreboard_url=ESPN_NCAAF_SCOREBOARD_URL,
    kalshi_to_espn=_KALSHI_TO_ESPN_NCAAF,
    team_codes=_NCAAF_TEAM_CODES,
    espn_extra_scoreboard_urls=(ESPN_NCAAF_FCS_SCOREBOARD_URL,),
)
# Earnings events have no ESPN game: no scoreboard URL is ever fetched
# (espn_enrichment=False) and the ticker parses to (event date, company).
EARNINGS = LeagueConfig(
    name="EARNINGS",
    series_ticker=EARNINGS_SERIES_TICKER,
    espn_scoreboard_url="",
    kalshi_to_espn={},
    espn_enrichment=False,
    series_per_company=True,
)


def classify_league(event_ticker: str) -> str | None:
    """The ``kalshi_events.league`` value for one event ticker: "NBA" for the
    NBA game series, "NFL" for the NFL game series, "CFB" for the college
    football game series, "EARNINGS" for earnings-call mention events,
    ``None`` otherwise.

    The sports branches use ``startswith("<series>-")`` — the exact Python
    equivalent of the edge function's old ``LIKE 'KXNBAGAME-%'`` /
    ``LIKE 'KXNFLGAME-%'`` rule — a dash after the series is required, so a
    bare series ticker or a longer prefix matches neither. The migration
    backfill (``20261130000400_kalshi_events_league.sql``) replicates this
    rule in SQL for NBA/NFL; the two must stay in lockstep. CFB postdates
    that backfill — there are no pre-existing CFB rows, so no SQL twin is
    needed. The earnings branch matches the bare prefix (no dash): earnings
    series are per company, so the company code follows the prefix directly
    (``KXEARNINGSMENTIONNVDA-27FEB24``).
    """
    if event_ticker.startswith(SERIES_TICKER + "-"):
        return NBA.name
    if event_ticker.startswith(NFL_SERIES_TICKER + "-"):
        return NFL.name
    if event_ticker.startswith(NCAAF_SERIES_TICKER + "-"):
        return CFB.name
    if event_ticker.startswith(EARNINGS_SERIES_TICKER):
        return EARNINGS.name
    return None


@dataclass(frozen=True)
class MarketRecord:
    """One discovered Kalshi market, as persisted to ``kalshi_markets``."""

    ticker: str
    title: str
    close_time: str | None


@dataclass(frozen=True)
class EventRecord:
    """One discovered Kalshi event with its markets, as persisted to
    ``kalshi_events``/``kalshi_markets``.

    ``url`` is the event's web URL — the API-provided one when the Kalshi
    response carries it, else a constructed kalshi.com URL (see
    ``_event_url``) — so every persisted event has a non-null URL.

    ``away_team``/``home_team`` are the ordered ESPN abbreviations parsed
    from the ticker suffix; both are ``None`` when the ticker does not
    follow the ``<YYMMM><DD><AWAY><HOME>`` convention — such an event is
    still discovered (and subscribed) but skipped for persistence, which
    requires NOT NULL teams.

    ``espn_status`` is the matched ESPN game's status name verbatim (e.g.
    ``STATUS_SCHEDULED``/``STATUS_IN_PROGRESS``/``STATUS_FINAL``) and
    ``espn_end_ts`` the candidate end time (the explicit ESPN end when the
    payload carries one, else the scan time when ESPN reports the game
    completed); both are ``None`` when no ESPN game matched, and
    ``espn_end_ts`` is ``None`` for a not-yet-completed game. The
    first-seen-completed rule (a stored end is never overwritten) is applied
    at persistence, where the stored row is read.

    ``espn_period``/``espn_time_remaining``/``espn_home_score``/
    ``espn_away_score`` are the matched game's live state (period, display
    clock, and home/away score), attached only once the game is past
    ``STATUS_SCHEDULED`` — a pre-game or unmatched event keeps them ``None``,
    and a field ESPN omits is ``None`` rather than fabricated.

    ``event_date`` (ISO ``YYYY-MM-DD``) and ``company_ticker`` are the
    earnings fields (HIP-106): the earnings-call date and the company code
    parsed from a ``KXEARNINGSMENTION<COMPANY>-<YYMMM><DD>`` ticker. They
    stay ``None`` on sports events and on earnings events whose ticker does
    not follow the convention — such an event is still discovered (and
    subscribed) but skipped for persistence, exactly like a sports event
    with no team data.
    """

    event_ticker: str
    title: str
    url: str
    espn_start_ts: str | None
    away_team: str | None
    home_team: str | None
    markets: tuple[MarketRecord, ...]
    espn_status: str | None = None
    espn_end_ts: str | None = None
    espn_period: int | None = None
    espn_time_remaining: str | None = None
    espn_home_score: int | None = None
    espn_away_score: int | None = None
    event_date: str | None = None
    company_ticker: str | None = None


@dataclass(frozen=True)
class EspnGame:
    """One ESPN scoreboard game: the scheduled start (ISO 8601), the status
    name verbatim (``status.type.name``), whether ESPN reports the game
    completed (``status.type.completed``), and the explicit end timestamp
    (``status.type.endTime``) when the payload carries one — current
    scoreboard payloads are not known to, so this is in practice ``None``
    and the first-seen-completed fallback applies.

    ``period`` (``status.period``), ``clock`` (``status.displayClock``,
    stored verbatim), and ``home_score``/``away_score`` (the competitors'
    ``score`` keyed by the sibling ``homeAway``) are the live game state —
    the same field names for NBA and NFL (verified against live scoreboard
    payloads, 2026-11-30). Any of them is ``None`` when the payload omits
    the field; an absent field is never fabricated."""

    start_ts: str
    status: str
    completed: bool
    end_ts: str | None
    period: int | None
    clock: str | None
    home_score: int | None
    away_score: int | None


class EventMarketsError(RuntimeError):
    """Raised when event/market data cannot be fetched or is malformed."""


class RateLimitExhaustedError(EventMarketsError):
    """Raised when HTTP 429 retries are exhausted for one Kalshi REST request.

    A subclass of ``EventMarketsError`` so existing handlers that catch the
    parent still see it; discovery catches it specifically to skip one event
    instead of failing the whole scan.
    """


class KalshiAuthError(EventMarketsError):
    """Raised when a Kalshi REST request cannot be authenticated.

    Covers blank credentials (raised before any request leaves the process)
    and Kalshi rejecting the key (HTTP 401/403). Never retried and never
    converted into a per-event skip: the whole scan aborts rather than
    falling back to unsigned requests.
    """


class EspnFetchError(RuntimeError):
    """Raised when the ESPN scoreboard cannot be fetched or is malformed.

    Single seam for every ESPN failure — HTTP error, timeout, connection
    error, malformed JSON, or a malformed payload. Never raised past
    ``discover_markets``: the enrichment pass catches it and logs a warning.
    """


def _get_json(url: str, context: str, api_key_id: str, private_key_pem: str) -> dict:
    """GET one signed URL and parse the JSON body; every failure — auth
    failure, HTTP error, connection error, timeout, or malformed body —
    raises an EventMarketsError naming what was requested.

    Every request carries Kalshi API-key auth headers signing
    ``<timestamp>GET<path>`` (query string excluded). Blank credentials raise
    ``KalshiAuthError`` before any request is made; HTTP 401/403 raises
    ``KalshiAuthError`` immediately — never retried, never an unsigned retry.
    HTTP 429 (rate limit) is retried with exponential backoff (initial wait
    doubling per attempt, capped at ``RETRY_MAX_WAIT``) up to ``MAX_RETRIES``
    times; exhausting retries raises ``RateLimitExhaustedError``. Any other
    HTTP status raises ``EventMarketsError`` immediately, without a retry.
    """
    try:
        headers = kalshi_auth_headers(
            api_key_id, private_key_pem, "GET", urllib.parse.urlsplit(url).path
        )
    except _SigningAuthError as exc:
        raise KalshiAuthError(str(exc)) from exc
    request = urllib.request.Request(url, headers=headers)
    body = b""
    for attempt in range(MAX_RETRIES + 1):
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                body = response.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise KalshiAuthError(
                    f"Kalshi rejected API credentials (HTTP {exc.code}) for {context} — "
                    "check KALSHI_API_KEY_ID/KALSHI_PRIVATE_KEY"
                ) from exc
            if exc.code != 429:
                raise EventMarketsError(
                    f"Kalshi REST request for {context} failed: HTTP {exc.code}"
                ) from exc
            if attempt == MAX_RETRIES:
                raise RateLimitExhaustedError(
                    f"Kalshi REST request for {context} still rate-limited "
                    f"after {MAX_RETRIES} retries: HTTP {exc.code}"
                ) from exc
            wait = min(RETRY_INITIAL_WAIT * RETRY_BACKOFF_FACTOR**attempt, RETRY_MAX_WAIT)
            print(
                f"Kalshi REST request for {context} rate-limited (HTTP 429); "
                f"retry {attempt + 1}/{MAX_RETRIES} in {wait:.1f}s",
                file=sys.stderr,
            )
            time.sleep(wait)
            continue
        except urllib.error.URLError as exc:
            raise EventMarketsError(
                f"Kalshi REST request for {context} failed: {exc.reason}"
            ) from exc
        except TimeoutError as exc:  # includes socket.timeout (same class since 3.10)
            raise EventMarketsError(f"Kalshi REST request for {context} timed out") from exc
        break
    try:
        return json.loads(body)
    except json.JSONDecodeError as exc:
        raise EventMarketsError(
            f"Kalshi REST request for {context} returned malformed JSON"
        ) from exc


def fetch_open_events(
    rest_url: str, api_key_id: str, private_key_pem: str, league: LeagueConfig = NBA
) -> list[dict]:
    """Return every open event in the league's series, following the response
    cursor so events are never silently truncated.

    A ``series_per_company`` league (earnings) has no single series to
    filter on server-side — the company code is embedded in each series
    ticker — so the fetch paginates every open event and keeps the ones
    whose event ticker starts with the league's prefix.
    """
    events: list[dict] = []
    cursor = ""
    context = (
        f"series prefix {league.series_ticker}"
        if league.series_per_company
        else f"series {league.series_ticker}"
    )
    for _ in range(MAX_PAGES):
        if league.series_per_company:
            query = {"status": "open", "limit": "200"}
        else:
            query = {"series_ticker": league.series_ticker, "status": "open", "limit": "200"}
        if cursor:
            query["cursor"] = cursor
        url = f"{rest_url}/events?{urllib.parse.urlencode(query)}"
        payload = _get_json(url, context, api_key_id, private_key_pem)
        for event in payload.get("events", []):
            if not isinstance(event, dict) or not event.get("event_ticker"):
                raise EventMarketsError(f"Kalshi {context} returned a malformed event entry")
            if league.series_per_company and not event["event_ticker"].startswith(
                league.series_ticker
            ):
                continue
            events.append(event)
        cursor = payload.get("cursor") or ""
        if not cursor:
            break
    else:
        raise EventMarketsError(f"Kalshi {context} pagination exceeded {MAX_PAGES} pages")
    return events


def fetch_event_markets(
    rest_url: str, event_ticker: str, api_key_id: str, private_key_pem: str
) -> list[dict]:
    """Return every market entry of ``event_ticker``, following the response
    cursor so markets are never silently truncated. An event with zero
    markets yields an empty list — qualification is decided by the caller.
    """
    markets: list[dict] = []
    cursor = ""
    for _ in range(MAX_PAGES):
        query = {"event_ticker": event_ticker, "limit": "1000"}
        if cursor:
            query["cursor"] = cursor
        url = f"{rest_url}/markets?{urllib.parse.urlencode(query)}"
        payload = _get_json(url, f"event {event_ticker}", api_key_id, private_key_pem)
        markets.extend(payload.get("markets", []))
        cursor = payload.get("cursor") or ""
        if not cursor:
            break
    else:
        raise EventMarketsError(
            f"Kalshi event {event_ticker} pagination exceeded {MAX_PAGES} pages"
        )
    return markets


def fetch_market(rest_url: str, market_ticker: str, api_key_id: str, private_key_pem: str) -> dict:
    """Return one market's current payload (carrying ``status``/``result``)
    via a signed GET of ``/markets/{ticker}``. Shares ``_get_json`` with the
    discovery fetches, so auth, 429 backoff, and fail-fast error semantics
    are identical; a payload without a ``market`` object raises
    ``EventMarketsError``.
    """
    url = f"{rest_url}/markets/{market_ticker}"
    payload = _get_json(url, f"market {market_ticker}", api_key_id, private_key_pem)
    market = payload.get("market")
    if not isinstance(market, dict):
        raise EventMarketsError(f"Kalshi market {market_ticker} returned a malformed payload")
    return market


# Market statuses that mean Kalshi has reported a settlement.
_SETTLED_STATUSES = frozenset({"settled", "determined", "finalized"})


def winning_side_from_result(market: dict) -> str | None:
    """Map a market payload to the winning side persisted on ``kalshi_markets``.

    A settled market (status in ``_SETTLED_STATUSES``) maps to "YES"/"NO" for
    a yes/no result and "VOID" for any other (empty/scalar) settlement. An
    unsettled market returns ``None`` — the caller keeps polling. Never
    guesses: a result field on an unsettled market is ignored.
    """
    if market.get("status") not in _SETTLED_STATUSES:
        return None
    result = market.get("result")
    if result == "yes":
        return "YES"
    if result == "no":
        return "NO"
    return "VOID"


def _market_fields(market: dict, event_ticker: str) -> tuple[str, str, str]:
    """Validate one market entry, returning (ticker, title, close_time).

    Malformed entries raise ``EventMarketsError`` naming the event — they are
    never silently skipped, because the skipped entry could be the market
    that qualifies the event.
    """
    if not isinstance(market, dict):
        raise EventMarketsError(f"Kalshi event {event_ticker} returned a malformed market entry")
    try:
        ticker = market["ticker"]
        title = market["title"]
        close_raw = market["close_time"]
    except KeyError as exc:
        raise EventMarketsError(
            f"Kalshi event {event_ticker} returned a malformed market entry "
            f"(missing field {exc.args[0]!r})"
        ) from exc
    if not all(isinstance(value, str) for value in (ticker, title, close_raw)):
        raise EventMarketsError(
            f"Kalshi event {event_ticker} returned a malformed market entry "
            "(ticker, title, and close_time must all be strings)"
        )
    return ticker, title, close_raw


# Kalshi ticker suffix: <YYMMM><DD><AWAY><HOME>, e.g. "26NOV24BOSMIA".
# Team codes are 2-3 letters (NFL has 2-letter codes — TB, SF, KC, ...), so
# the team segment is variable-length and split per league in
# ``_parse_ticker_suffix``.
_TICKER_SUFFIX = re.compile(r"^(\d{2})([A-Z]{3})(\d{2})([A-Z]+)$")
_MONTHS = {
    "JAN": 1,
    "FEB": 2,
    "MAR": 3,
    "APR": 4,
    "MAY": 5,
    "JUN": 6,
    "JUL": 7,
    "AUG": 8,
    "SEP": 9,
    "OCT": 10,
    "NOV": 11,
    "DEC": 12,
}


def _split_team_codes(segment: str, team_codes: frozenset[str]) -> tuple[str, str] | None:
    """Split a team segment into two known codes at every candidate point;
    ``None`` when zero splits validate (unknown codes) or more than one does
    (ambiguous — never guessed)."""
    splits = [
        (segment[:i], segment[i:])
        for i in range(2, len(segment) - 1)
        if segment[:i] in team_codes and segment[i:] in team_codes
    ]
    if len(splits) != 1:
        return None
    return splits[0]


def _parse_ticker_suffix(event_ticker, league: LeagueConfig = NBA) -> tuple[date, str, str] | None:
    """Parse a Kalshi event ticker (``KXNBAGAME-<YYMMM><DD><AWAY><HOME>``,
    e.g. ``KXNBAGAME-26NOV24BOSMIA``) into the ET game date and the ORDERED
    raw Kalshi away/home team codes. Returns ``None`` when the ticker does
    not follow the convention.

    The team segment is split per league: with no known-code set (NBA) it
    must be exactly 3+3 letters; with a known-code set (NFL and CFB, whose
    codes are variable-length) the unique split into two known codes wins,
    and zero or ambiguous splits return ``None``.
    """
    if not isinstance(event_ticker, str):
        return None
    match = _TICKER_SUFFIX.match(event_ticker.rsplit("-", 1)[-1])
    if match is None:
        return None
    yy, month_raw, dd, segment = match.groups()
    month = _MONTHS.get(month_raw)
    if month is None:
        return None
    try:
        game_date = date(2000 + int(yy), month, int(dd))
    except ValueError:
        return None
    if league.team_codes is None:
        if len(segment) != 6:
            return None
        return game_date, segment[:3], segment[3:]
    teams = _split_team_codes(segment, league.team_codes)
    if teams is None:
        return None
    return game_date, teams[0], teams[1]


# Earnings event tickers (verified 2026-12-04 against the public Kalshi API)
# look like KXEARNINGSMENTIONNVDA-27FEB24: the per-company series prefix,
# a dash, then <YYMMM><DD> — the earnings-call date.
_EARNINGS_DATE_SUFFIX = re.compile(r"^(\d{2})([A-Z]{3})(\d{2})$")
_EARNINGS_COMPANY = re.compile(r"^[A-Z0-9]+$")


def _parse_earnings_suffix(event_ticker) -> tuple[date, str] | None:
    """Parse an earnings event ticker (``KXEARNINGSMENTION<COMPANY>-<YYMMM><DD>``,
    e.g. ``KXEARNINGSMENTIONNVDA-27FEB24``) into the earnings-call date and
    the company code. Returns ``None`` when the ticker does not follow the
    convention — the caller persists nothing for it and logs a warning,
    never guessing (the same rule as unparseable sports tickers).

    Earnings tickers never go through ``_parse_ticker_suffix``: a team split
    would fabricate away/home "teams" out of the company code.
    """
    if not isinstance(event_ticker, str):
        return None
    if not event_ticker.startswith(EARNINGS_SERIES_TICKER):
        return None
    company, sep, suffix = event_ticker[len(EARNINGS_SERIES_TICKER) :].rpartition("-")
    if not sep or not company or _EARNINGS_COMPANY.fullmatch(company) is None:
        return None
    match = _EARNINGS_DATE_SUFFIX.match(suffix)
    if match is None:
        return None
    yy, month_raw, dd = match.groups()
    month = _MONTHS.get(month_raw)
    if month is None:
        return None
    try:
        return date(2000 + int(yy), month, int(dd)), company
    except ValueError:
        return None


def _kalshi_matchup(event_ticker, league: LeagueConfig = NBA) -> tuple[date, frozenset[str]] | None:
    """The ET game date and order-insensitive pair of ESPN team
    abbreviations used for matching, or ``None`` when the ticker does not
    follow the convention — the caller degrades to the "no matching ESPN
    game" warning, never a crash and never a silently dropped event.
    """
    parsed = _parse_ticker_suffix(event_ticker, league)
    if parsed is None:
        return None
    game_date, away, home = parsed
    pair = frozenset((league.kalshi_to_espn.get(away, away), league.kalshi_to_espn.get(home, home)))
    if len(pair) != 2:
        return None
    return game_date, pair


def _fetch_espn_scoreboard(date_str: str, scoreboard_url: str) -> dict:
    """GET the league's ESPN scoreboard for one date (``YYYYMMDD`` — a single
    date, never comma-joined) and return the parsed JSON body. Every failure
    — HTTP error, timeout, connection error, malformed JSON — raises
    ``EspnFetchError``.
    """
    # A base URL may already carry a query (the CFB FCS URL pins groups=81).
    separator = "&" if "?" in scoreboard_url else "?"
    request = urllib.request.Request(f"{scoreboard_url}{separator}dates={date_str}")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            body = response.read()
    except urllib.error.HTTPError as exc:
        raise EspnFetchError(f"ESPN scoreboard request failed: HTTP {exc.code}") from exc
    except urllib.error.URLError as exc:
        raise EspnFetchError(f"ESPN scoreboard request failed: {exc.reason}") from exc
    except TimeoutError as exc:  # includes socket.timeout (same class since 3.10)
        raise EspnFetchError("ESPN scoreboard request timed out") from exc
    try:
        return json.loads(body)
    except json.JSONDecodeError as exc:
        raise EspnFetchError("ESPN scoreboard returned malformed JSON") from exc


def _espn_game(entry) -> tuple[date, frozenset[str], EspnGame]:
    """Validate one ESPN scoreboard entry, returning its (ET date,
    team-abbreviation pair, parsed game). Missing or wrong-typed fields —
    start time, matchup, or the status block — raise ``EspnFetchError``, the
    single error seam."""
    if not isinstance(entry, dict):
        raise EspnFetchError("ESPN scoreboard returned a malformed event entry")
    raw_start = entry.get("date")
    if not isinstance(raw_start, str):
        raise EspnFetchError("ESPN scoreboard returned a game without a start time")
    try:
        start = datetime.fromisoformat(raw_start)
    except ValueError as exc:
        raise EspnFetchError(
            f"ESPN scoreboard returned an unparseable start time {raw_start!r}"
        ) from exc
    if start.tzinfo is None:
        raise EspnFetchError(f"ESPN scoreboard returned a timezone-naive start time {raw_start!r}")
    try:
        competitors = entry["competitions"][0]["competitors"]
        pair = frozenset(competitor["team"]["abbreviation"] for competitor in competitors)
    except (KeyError, IndexError, TypeError) as exc:
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable matchup") from exc
    if len(pair) != 2 or not all(isinstance(abbr, str) and abbr for abbr in pair):
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable matchup")
    try:
        status_block = entry["status"]
        status_type = status_block["type"]
        status = status_type["name"]
        completed = status_type["completed"]
    except (KeyError, TypeError) as exc:
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable status") from exc
    if not isinstance(status, str) or not status or not isinstance(completed, bool):
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable status")
    home_score, away_score = _espn_scores(competitors)
    game = EspnGame(
        start_ts=start.isoformat(),
        status=status,
        completed=completed,
        end_ts=_espn_end_ts(status_type),
        period=_espn_period(status_block),
        clock=_espn_clock(status_block),
        home_score=home_score,
        away_score=away_score,
    )
    return start.astimezone(_EASTERN).date(), pair, game


def _describe_espn_entry(entry) -> str:
    """Best-effort identifiers for a scoreboard entry that failed parsing —
    ESPN event id, name, start time, and any team abbreviations/display names
    present. Never raises: it runs on exactly the entries ``_espn_game``
    rejected, so every extraction is defensive."""
    if not isinstance(entry, dict):
        return repr(entry)[:200]
    parts = []
    for key in ("id", "name", "date"):
        value = entry.get(key)
        if value is not None:
            parts.append(f"{key}={value!r}")
    teams = []
    try:
        competitors = entry["competitions"][0]["competitors"]
    except (KeyError, IndexError, TypeError):
        competitors = []
    if isinstance(competitors, list):
        for competitor in competitors:
            team = competitor.get("team") if isinstance(competitor, dict) else None
            if not isinstance(team, dict):
                continue
            for key in ("abbreviation", "displayName"):
                value = team.get(key)
                if isinstance(value, str) and value:
                    teams.append(value)
                    break
    if teams:
        parts.append(f"teams={teams}")
    return ", ".join(parts) if parts else repr(entry)[:200]


def _espn_period(status_block: dict) -> int | None:
    """The game's current period (``status.period``), or ``None`` when the
    payload omits it — absence is never fabricated into a value. A
    present-but-wrong-typed value raises ``EspnFetchError`` like every other
    field."""
    period = status_block.get("period")
    if period is None:
        return None
    if isinstance(period, bool) or not isinstance(period, int):
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable period")
    return period


def _espn_clock(status_block: dict) -> str | None:
    """The game's time remaining (``status.displayClock``) verbatim, or
    ``None`` when the payload omits it. A present-but-wrong-typed value
    raises ``EspnFetchError`` like every other field."""
    clock = status_block.get("displayClock")
    if clock is None:
        return None
    if not isinstance(clock, str):
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable clock")
    return clock


def _espn_scores(competitors: list) -> tuple[int | None, int | None]:
    """(home, away) scores from the competitors' ``score`` fields, keyed by
    the sibling ``homeAway``; a side whose score the payload omits is
    ``None`` — never fabricated. A present score with an unknown side or a
    non-numeric value raises ``EspnFetchError`` like every other field."""
    scores: dict[str, int] = {}
    for competitor in competitors:
        raw_score = competitor.get("score")
        if raw_score is None:
            continue
        side = competitor.get("homeAway")
        if side not in ("home", "away"):
            raise EspnFetchError("ESPN scoreboard returned a game with an unparseable score")
        if isinstance(raw_score, bool) or not isinstance(raw_score, (str, int)):
            raise EspnFetchError("ESPN scoreboard returned a game with an unparseable score")
        try:
            scores[side] = int(raw_score)
        except ValueError as exc:
            raise EspnFetchError(
                "ESPN scoreboard returned a game with an unparseable score"
            ) from exc
    return scores.get("home"), scores.get("away")


def _espn_end_ts(status_type: dict) -> str | None:
    """The game's explicit end timestamp (``status.type.endTime``) normalized
    to ISO 8601, or ``None`` when the payload carries none — the common case.
    A present-but-malformed value raises ``EspnFetchError`` like every other
    field; it is never silently dropped."""
    raw_end = status_type.get("endTime")
    if raw_end is None:
        return None
    if not isinstance(raw_end, str):
        raise EspnFetchError("ESPN scoreboard returned a game with an unparseable end time")
    try:
        end = datetime.fromisoformat(raw_end)
    except ValueError as exc:
        raise EspnFetchError(
            f"ESPN scoreboard returned an unparseable end time {raw_end!r}"
        ) from exc
    if end.tzinfo is None:
        raise EspnFetchError(f"ESPN scoreboard returned a timezone-naive end time {raw_end!r}")
    return end.isoformat()


def fetch_espn_games(
    now: datetime, league: LeagueConfig = NBA, days: int = ESPN_LOOKAHEAD_DAYS
) -> dict[tuple[date, frozenset[str]], EspnGame]:
    """Map each of the league's ESPN games' (ET date, team pair) to its
    parsed ``EspnGame``.

    Per ET day from today through today+days-1 inclusive (``days`` days), one
    unsigned GET per scoreboard URL — the league's primary plus any
    ``espn_extra_scoreboard_urls`` (CFB adds the FCS scoreboard, whose games
    the default endpoint omits) — each with a single ``dates=YYYYMMDD``
    (never comma-joined), 10s timeout, no retries, and ``ESPN_REQUEST_DELAY``
    seconds of pacing between requests; the per-date, per-URL results are
    merged. Keys are ``(et_date, frozenset({away_abbr, home_abbr}))`` —
    order-insensitive and date-constrained. Any one request failing — HTTP
    error, timeout, connection error, or malformed JSON — raises
    ``EspnFetchError``. A single malformed entry (a missing/wrong-typed
    field, e.g. an ESPN placeholder game with no real matchup) is skipped
    with a warning naming its identifiers; the rest of the batch is kept.
    """
    start_local = now.astimezone(_EASTERN).replace(hour=0, minute=0, second=0, microsecond=0)
    games: dict[tuple[date, frozenset[str]], EspnGame] = {}
    scoreboard_urls = (league.espn_scoreboard_url, *league.espn_extra_scoreboard_urls)
    for i in range(days):
        date_str = (start_local + timedelta(days=i)).strftime("%Y%m%d")
        for scoreboard_url in scoreboard_urls:
            payload = _fetch_espn_scoreboard(date_str, scoreboard_url)
            entries = payload.get("events") if isinstance(payload, dict) else None
            if not isinstance(entries, list):
                raise EspnFetchError("ESPN scoreboard returned a malformed payload")
            for entry in entries:
                try:
                    et_date, pair, game = _espn_game(entry)
                except EspnFetchError as exc:
                    print(
                        "warning: skipping unparseable ESPN scoreboard game "
                        f"({_describe_espn_entry(entry)}): {exc}",
                        file=sys.stderr,
                    )
                    continue
                games[(et_date, pair)] = game
            time.sleep(ESPN_REQUEST_DELAY)
    return games


def _attach_espn_game_info(
    records: list[EventRecord], now: datetime, league: LeagueConfig = NBA
) -> list[EventRecord]:
    """ESPN enrichment: for each qualifying Kalshi event (scan order), log
    the matched ESPN scheduled start and status next to its ticker, or a
    warning when no ESPN game matches. An ESPN fetch failure logs one warning
    naming every qualifying event and never raises. Returns the records with
    ``espn_start_ts``/``espn_status`` set and the end-time candidate
    (``espn_end_ts``: the explicit ESPN end when present, else the scan time
    when the game is completed, else ``None``) where a game matched; a game
    past ``STATUS_SCHEDULED`` also attaches its live state (period, display
    clock, home/away score), while a scheduled or unmatched event keeps the
    live-state fields ``None``. No outcome of this pass changes which events
    or markets were discovered.

    A league with ``espn_enrichment=False`` (earnings) returns immediately:
    no ESPN request is ever made for it and the records pass through
    unchanged.
    """
    if not records or not league.espn_enrichment:
        return records
    try:
        games = fetch_espn_games(now, league)
    except EspnFetchError as exc:
        tickers = ", ".join(record.event_ticker for record in records)
        print(
            f"warning: ESPN start-time fetch failed for Kalshi events {tickers}: {exc}",
            file=sys.stderr,
        )
        return records
    enriched: list[EventRecord] = []
    for record in records:
        matchup = _kalshi_matchup(record.event_ticker, league)
        if matchup is None:
            print(
                f"warning: Kalshi event {record.event_ticker} has an unparseable ticker "
                "date or team codes; skipping ESPN matching",
                file=sys.stderr,
            )
            enriched.append(record)
            continue
        game = games.get(matchup)
        if game is None:
            print(
                f"warning: no matching ESPN game for Kalshi event {record.event_ticker}",
                file=sys.stderr,
            )
            enriched.append(record)
        else:
            end_ts = game.end_ts
            if end_ts is None and game.completed:
                end_ts = now.isoformat()
            print(
                f"{record.event_ticker}: ESPN scheduled start {game.start_ts} "
                f"(status {game.status})",
                file=sys.stderr,
            )
            # Live state attaches only once the game is past pre-game; a
            # scheduled game leaves the fields None so pre-game rows stay
            # NULL by construction.
            live_state = (
                {}
                if game.status == _STATUS_SCHEDULED
                else {
                    "espn_period": game.period,
                    "espn_time_remaining": game.clock,
                    "espn_home_score": game.home_score,
                    "espn_away_score": game.away_score,
                }
            )
            enriched.append(
                replace(
                    record,
                    espn_start_ts=game.start_ts,
                    espn_status=game.status,
                    espn_end_ts=end_ts,
                    **live_state,
                )
            )
    return enriched


def _event_url(event: dict, league: LeagueConfig) -> str:
    """The event's web URL: the API-provided one when the Kalshi response
    carries a non-empty ``https://`` URL on a kalshi.com host, else the
    constructed kalshi.com market URL (series and event ticker lowercased) —
    so every persisted event has a non-null URL by construction. Anything
    else — non-https schemes (``http:``, ``javascript:``, ...) or https URLs
    on a foreign host — is rejected at this single writer so a future
    consumer rendering ``kalshi_events.url`` never sees an open-redirect or
    phishing value planted by a malformed upstream response."""
    url = event.get("url")
    if isinstance(url, str):
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        if parts.scheme == "https" and (host == "kalshi.com" or host.endswith(".kalshi.com")):
            return url
    return (
        f"https://kalshi.com/markets/{league.series_ticker.lower()}/{event['event_ticker'].lower()}"
    )


def discover_events(
    rest_url: str, now: datetime, api_key_id: str, private_key_pem: str, league: LeagueConfig = NBA
) -> list[EventRecord]:
    """Return one ``EventRecord`` per qualifying event of the league, markets
    attached.

    An open event qualifies when it has at least one well-formed market,
    regardless of market type. All markets of a qualifying event are
    ingested regardless of close time — no event is excluded based on its
    close timestamp. Malformed market entries raise
    ``EventMarketsError``; the WebSocket caller logs it and the
    next scheduled scan retries. Returns ``[]`` when nothing qualifies.

    Every request is authenticated with ``api_key_id``/``private_key_pem``.
    HTTP 401/403 (rejected credentials) aborts the whole scan via
    ``KalshiAuthError`` — it is never converted into a per-event skip.

    HTTP 429 responses on a single event's markets fetch are retried with
    exponential backoff by ``_get_json``; if the retries are exhausted, that
    event is skipped (its ticker and the final error are logged to stderr) and
    the scan continues with the remaining events, printing a skip/resolved
    summary at the end. A 429 exhausting retries on the series-level events
    fetch still fails the whole scan via ``EventMarketsError``.

    After the scan, an enrichment pass attaches each qualifying event's ESPN
    scheduled start time, status, and end-time candidate (see
    ``_attach_espn_game_info``); it never changes which events were
    discovered.
    """
    records: list[EventRecord] = []
    skipped: list[str] = []
    events = fetch_open_events(rest_url, api_key_id, private_key_pem, league)
    for event in events:
        event_ticker = event["event_ticker"]
        try:
            markets = fetch_event_markets(rest_url, event_ticker, api_key_id, private_key_pem)
        except RateLimitExhaustedError as exc:
            print(f"Skipping Kalshi event {event_ticker}: {exc}", file=sys.stderr)
            skipped.append(event_ticker)
            continue
        market_records: list[MarketRecord] = []
        for market in markets:
            ticker, title, close_raw = _market_fields(market, event_ticker)
            market_records.append(MarketRecord(ticker=ticker, title=title, close_time=close_raw))
        if not market_records:
            continue
        away_team = home_team = None
        event_date = company_ticker = None
        if league.espn_enrichment:
            parsed = _parse_ticker_suffix(event_ticker, league)
            if parsed is not None:
                _game_date, away_raw, home_raw = parsed
                away_team = league.kalshi_to_espn.get(away_raw, away_raw)
                home_team = league.kalshi_to_espn.get(home_raw, home_raw)
        else:
            # Earnings tickers parse to (event date, company) — never
            # through the team split, which would fabricate away/home
            # "teams" out of the company code.
            earnings = _parse_earnings_suffix(event_ticker)
            if earnings is not None:
                day, company_ticker = earnings
                event_date = day.isoformat()
        title = event.get("title")
        records.append(
            EventRecord(
                event_ticker=event_ticker,
                title=title if isinstance(title, str) and title else event_ticker,
                url=_event_url(event, league),
                espn_start_ts=None,
                away_team=away_team,
                home_team=home_team,
                markets=tuple(market_records),
                event_date=event_date,
                company_ticker=company_ticker,
            )
        )
    if skipped:
        print(
            f"{league.name} scan: {len(skipped)} event(s) skipped after rate-limit "
            f"retries, {len(records)} resolved",
            file=sys.stderr,
        )
    return _attach_espn_game_info(records, now, league)


def markets_by_event(records: list[EventRecord]) -> dict[str, list[str]]:
    """Map each event ticker to its market tickers — the one place the
    subscription shape is derived, shared by ``discover_markets`` and the
    WebSocket server."""
    return {record.event_ticker: [market.ticker for market in record.markets] for record in records}


def discover_markets(
    rest_url: str, now: datetime, api_key_id: str, private_key_pem: str, league: LeagueConfig = NBA
) -> dict[str, list[str]]:
    """Map each qualifying event ticker of the league to its market tickers.

    Thin wrapper over ``discover_events`` (whose docstring carries the full
    scan contract) deriving the ``dict[str, list[str]]`` shape the
    subscription logic consumes.
    """
    records = discover_events(rest_url, now, api_key_id, private_key_pem, league)
    return markets_by_event(records)
