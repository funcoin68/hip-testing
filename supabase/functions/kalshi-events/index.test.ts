// Behavioral tests for the /kalshi-events edge function: method handling,
// fail-closed CORS, query-param validation, and the pure filterEvents rule
// (league equality; active = not STATUS_FINAL; finished = STATUS_FINAL with
// a scheduled start inside the trailing 48h). Imports the handler from
// handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/kalshi-events/
// (--allow-env: the tests set/unset KALSHI_EVENTS_ALLOWED_ORIGINS per case.)

import {
  deriveWinner,
  filterEvents,
  handler,
  json,
  type KalshiEventRow,
  type KalshiMarketRow,
  toPublicRow,
} from "./handler.ts";

const ORIGIN = "https://www.oddsbuddy.us";
const NOW = Date.parse("2026-11-30T20:00:00Z");
const HOUR = 3600e3;

function row(overrides: Partial<KalshiEventRow>): KalshiEventRow {
  return {
    id: 1,
    event_ticker: "KXNBAGAME-26NOV30BOSMIA",
    title: "Celtics vs Heat",
    away_team: "BOS",
    home_team: "MIA",
    espn_start_ts: new Date(NOW + 2 * HOUR).toISOString(),
    espn_status: "STATUS_SCHEDULED",
    espn_end_ts: null,
    url: "https://kalshi.com/markets/kxnbagame/kxnbagame-26nov30bosmia",
    league: "NBA",
    espn_period: null,
    espn_time_remaining: null,
    espn_home_score: null,
    espn_away_score: null,
    whale_home_volume: 0,
    whale_away_volume: 0,
    ...overrides,
  };
}

function withOrigins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("KALSHI_EVENTS_ALLOWED_ORIGINS");
  if (value === undefined) Deno.env.delete("KALSHI_EVENTS_ALLOWED_ORIGINS");
  else Deno.env.set("KALSHI_EVENTS_ALLOWED_ORIGINS", value);
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("KALSHI_EVENTS_ALLOWED_ORIGINS");
    else Deno.env.set("KALSHI_EVENTS_ALLOWED_ORIGINS", previous);
  });
}

/* ================= filterEvents: active ================= */

Deno.test("filterEvents: active keeps scheduled and in-progress, drops final", () => {
  const rows = [
    row({ event_ticker: "A", espn_status: "STATUS_SCHEDULED" }),
    row({ event_ticker: "B", espn_status: "STATUS_IN_PROGRESS" }),
    row({ event_ticker: "C", espn_status: "STATUS_FINAL" }),
    row({ event_ticker: "D", espn_status: "STATUS_POSTPONED" }),
  ];
  const out = filterEvents(rows, "NBA", "active", NOW);
  const tickers = out.map((r) => r.event_ticker);
  if (tickers.join(",") !== "A,B,D") {
    throw new Error(`expected active [A,B,D], got [${tickers.join(",")}]`);
  }
});

Deno.test("filterEvents: active drops rows with NULL espn_status or NULL espn_start_ts", () => {
  const rows = [
    row({ event_ticker: "NOSTATUS", espn_status: null }),
    row({ event_ticker: "NOSTART", espn_start_ts: null }),
    row({ event_ticker: "OK" }),
  ];
  const out = filterEvents(rows, "NBA", "active", NOW);
  if (out.length !== 1 || out[0].event_ticker !== "OK") {
    throw new Error(`expected only OK, got ${JSON.stringify(out.map((r) => r.event_ticker))}`);
  }
});

Deno.test("filterEvents: active sorts ascending by scheduled start", () => {
  const rows = [
    row({ event_ticker: "LATE", espn_start_ts: new Date(NOW + 5 * HOUR).toISOString() }),
    row({ event_ticker: "SOON", espn_start_ts: new Date(NOW + 1 * HOUR).toISOString() }),
    row({ event_ticker: "LIVE", espn_status: "STATUS_IN_PROGRESS", espn_start_ts: new Date(NOW - HOUR).toISOString() }),
  ];
  const tickers = filterEvents(rows, "NBA", "active", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "LIVE,SOON,LATE") {
    throw new Error(`expected ascending [LIVE,SOON,LATE], got [${tickers.join(",")}]`);
  }
});

/* ================= filterEvents: finished (48h window) ================= */

Deno.test("filterEvents: finished keeps finals inside 48h, drops finals outside", () => {
  const rows = [
    // 47h59m ago -> in
    row({
      event_ticker: "IN",
      espn_status: "STATUS_FINAL",
      espn_start_ts: new Date(NOW - (48 * HOUR - 60e3)).toISOString(),
    }),
    // 48h01m ago -> out
    row({
      event_ticker: "OUT",
      espn_status: "STATUS_FINAL",
      espn_start_ts: new Date(NOW - (48 * HOUR + 60e3)).toISOString(),
    }),
    // exactly 48h ago -> in (>= boundary)
    row({
      event_ticker: "EDGE",
      espn_status: "STATUS_FINAL",
      espn_start_ts: new Date(NOW - 48 * HOUR).toISOString(),
    }),
    // non-final inside the window -> not finished
    row({
      event_ticker: "LIVE",
      espn_status: "STATUS_IN_PROGRESS",
      espn_start_ts: new Date(NOW - 2 * HOUR).toISOString(),
    }),
    // final with NULL start -> excluded
    row({ event_ticker: "NOSTART", espn_status: "STATUS_FINAL", espn_start_ts: null }),
  ];
  const out = filterEvents(rows, "NBA", "finished", NOW);
  const tickers = out.map((r) => r.event_ticker);
  if (tickers.join(",") !== "IN,EDGE") {
    throw new Error(`expected finished [IN,EDGE], got [${tickers.join(",")}]`);
  }
});

Deno.test("filterEvents: finished sorts descending by scheduled start", () => {
  const rows = [
    row({ event_ticker: "OLD", espn_status: "STATUS_FINAL", espn_start_ts: new Date(NOW - 30 * HOUR).toISOString() }),
    row({ event_ticker: "NEW", espn_status: "STATUS_FINAL", espn_start_ts: new Date(NOW - 5 * HOUR).toISOString() }),
  ];
  const tickers = filterEvents(rows, "NBA", "finished", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "NEW,OLD") {
    throw new Error(`expected descending [NEW,OLD], got [${tickers.join(",")}]`);
  }
});

/* ================= filterEvents: league equality (HIP-63) ================= */

Deno.test("filterEvents: NBA tab excludes NFL-league and NULL-league rows", () => {
  const rows = [
    row({ event_ticker: "NBA-ROW", league: "NBA" }),
    row({ event_ticker: "NFL-ROW", league: "NFL" }),
    row({ event_ticker: "NULL-ROW", league: null }),
  ];
  const tickers = filterEvents(rows, "NBA", "active", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "NBA-ROW") {
    throw new Error(`expected only NBA-ROW, got [${tickers.join(",")}]`);
  }
});

Deno.test("filterEvents: NFL tab excludes NBA-league and NULL-league rows", () => {
  const rows = [
    row({ event_ticker: "NBA-ROW", league: "NBA" }),
    row({ event_ticker: "NFL-ROW", league: "NFL" }),
    row({ event_ticker: "NULL-ROW", league: null }),
  ];
  const tickers = filterEvents(rows, "NFL", "active", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "NFL-ROW") {
    throw new Error(`expected only NFL-ROW, got [${tickers.join(",")}]`);
  }
});

Deno.test("filterEvents: CFB tab returns only CFB-league rows (HIP-88)", () => {
  const rows = [
    row({ event_ticker: "CFB-ROW", league: "CFB" }),
    row({ event_ticker: "NBA-ROW", league: "NBA" }),
    row({ event_ticker: "NFL-ROW", league: "NFL" }),
    row({ event_ticker: "NULL-ROW", league: null }),
  ];
  const tickers = filterEvents(rows, "CFB", "active", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "CFB-ROW") {
    throw new Error(`expected only CFB-ROW, got [${tickers.join(",")}]`);
  }
});

Deno.test("filterEvents: finished tab also excludes other-league and NULL-league rows", () => {
  const finalRow = (ticker: string, league: string | null) =>
    row({
      event_ticker: ticker,
      league,
      espn_status: "STATUS_FINAL",
      espn_start_ts: new Date(NOW - 5 * HOUR).toISOString(),
    });
  const rows = [finalRow("NBA-FINAL", "NBA"), finalRow("NFL-FINAL", "NFL"), finalRow("NULL-FINAL", null)];
  const tickers = filterEvents(rows, "NFL", "finished", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "NFL-FINAL") {
    throw new Error(`expected only NFL-FINAL, got [${tickers.join(",")}]`);
  }
});

/* ================= deriveWinner: winning side (HIP-92) ================= */

// A finished BKN @ TOR game (ESPN codes == Kalshi codes for both teams).
function finalEvent(overrides: Partial<KalshiEventRow> = {}): KalshiEventRow {
  return row({
    id: 7,
    event_ticker: "KXNBAGAME-26NOV27BKNTOR",
    away_team: "BKN",
    home_team: "TOR",
    espn_status: "STATUS_FINAL",
    ...overrides,
  });
}

function market(ticker: string, winningSide: string | null, eventId = 7): KalshiMarketRow {
  return { event_id: eventId, market_ticker: ticker, winning_side: winningSide };
}

Deno.test("deriveWinner: YES marks the team matching the market ticker suffix", () => {
  const winner = deriveWinner(finalEvent(), [market("KXNBAGAME-26NOV27BKNTOR-TOR", "YES")]);
  if (winner !== "TOR") throw new Error(`expected TOR, got ${winner}`);
});

Deno.test("deriveWinner: NO marks the opposing team", () => {
  const winner = deriveWinner(finalEvent(), [market("KXNBAGAME-26NOV27BKNTOR-TOR", "NO")]);
  if (winner !== "BKN") throw new Error(`expected BKN, got ${winner}`);
});

Deno.test("deriveWinner: Kalshi drift codes map to the stored ESPN team codes", () => {
  // NFL drift verified in nba_scanner.py: JAC -> JAX, WAS -> WSH.
  const nfl = finalEvent({
    event_ticker: "KXNFLGAME-26DEC07JACWAS",
    away_team: "JAX",
    home_team: "WSH",
  });
  const away = deriveWinner(nfl, [market("KXNFLGAME-26DEC07JACWAS-JAC", "YES")]);
  if (away !== "JAX") throw new Error(`expected JAX for ...-JAC YES, got ${away}`);
  const home = deriveWinner(nfl, [market("KXNFLGAME-26DEC07JACWAS-WAS", "YES")]);
  if (home !== "WSH") throw new Error(`expected WSH for ...-WAS YES, got ${home}`);
  // NO on the drifted away ticker marks the ESPN-coded home team.
  const no = deriveWinner(nfl, [market("KXNFLGAME-26DEC07JACWAS-JAC", "NO")]);
  if (no !== "WSH") throw new Error(`expected WSH for ...-JAC NO, got ${no}`);
});

Deno.test("deriveWinner: NULL winning_side and VOID-only resolve to null (pending)", () => {
  const event = finalEvent();
  const nullSide = deriveWinner(event, [market("KXNBAGAME-26NOV27BKNTOR-TOR", null)]);
  if (nullSide !== null) throw new Error(`expected null for NULL winning_side, got ${nullSide}`);
  const voidOnly = deriveWinner(event, [market("KXNBAGAME-26NOV27BKNTOR-TOR", "VOID")]);
  if (voidOnly !== null) throw new Error(`expected null for VOID-only, got ${voidOnly}`);
});

Deno.test("deriveWinner: a resolved suffix matching neither team yields null, never a guess", () => {
  const winner = deriveWinner(finalEvent(), [market("KXNBAGAME-26NOV27BKNTOR-BOS", "YES")]);
  if (winner !== null) throw new Error(`expected null for unknown suffix, got ${winner}`);
  const noUnknown = deriveWinner(finalEvent(), [market("KXNBAGAME-26NOV27BKNTOR-BOS", "NO")]);
  if (noUnknown !== null) {
    throw new Error(`expected null for NO with unknown suffix, got ${noUnknown}`);
  }
});

Deno.test("deriveWinner: conflicting resolved markets yield null and log an error", () => {
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    const winner = deriveWinner(finalEvent(), [
      market("KXNBAGAME-26NOV27BKNTOR-TOR", "YES"),
      market("KXNBAGAME-26NOV27BKNTOR-BKN", "YES"),
    ]);
    if (winner !== null) throw new Error(`expected null on conflict, got ${winner}`);
    if (!logged.some((l) => l.includes("KXNBAGAME-26NOV27BKNTOR"))) {
      throw new Error(`expected a console.error naming the event, got ${JSON.stringify(logged)}`);
    }
  } finally {
    console.error = originalError;
  }
});

Deno.test("deriveWinner: markets of other events are ignored", () => {
  const winner = deriveWinner(finalEvent(), [
    market("KXNBAGAME-26NOV27BKNTOR-TOR", "YES", 999), // different event_id
  ]);
  if (winner !== null) throw new Error(`expected null when only other-event markets, got ${winner}`);
});

Deno.test("toPublicRow: winner is one of away/home team or null (additive field)", () => {
  const event = finalEvent();
  const won = toPublicRow(event, [market("KXNBAGAME-26NOV27BKNTOR-TOR", "YES")]);
  if (won.winner !== "TOR") throw new Error(`expected winner TOR, got ${won.winner}`);
  const pending = toPublicRow(event, [market("KXNBAGAME-26NOV27BKNTOR-TOR", null)]);
  if (pending.winner !== null) throw new Error(`expected winner null, got ${pending.winner}`);
  // Default (no markets arg): unresolved, never undefined.
  const bare = toPublicRow(event);
  if (bare.winner !== null) throw new Error(`expected winner null without markets, got ${bare.winner}`);
  if (!JSON.stringify(bare).includes('"winner":null')) {
    throw new Error(`expected explicit "winner":null in JSON, got ${JSON.stringify(bare)}`);
  }
});

/* ================= toPublicRow: response contract (HIP-69) ================= */

Deno.test("toPublicRow emits exactly the public field set (no league)", () => {
  const out = toPublicRow(row({ league: "NBA" }));
  const keys = Object.keys(out).sort();
  const expected = [
    "away_team",
    "espn_away_score",
    "espn_end_ts",
    "espn_home_score",
    "espn_period",
    "espn_start_ts",
    "espn_status",
    "espn_time_remaining",
    "event_ticker",
    "home_team",
    "title",
    "url",
    "whale_away_volume",
    "whale_home_volume",
    "winner",
  ];
  if (keys.join(",") !== expected.join(",")) {
    throw new Error(`expected public fields [${expected.join(",")}], got [${keys.join(",")}]`);
  }
});

Deno.test("toPublicRow passes live-state values through verbatim", () => {
  const out = toPublicRow(
    row({
      espn_status: "STATUS_IN_PROGRESS",
      espn_period: 3,
      espn_time_remaining: "7:42",
      espn_home_score: 102,
      espn_away_score: 98,
    }),
  );
  if (out.espn_period !== 3) throw new Error(`expected period 3, got ${out.espn_period}`);
  if (out.espn_time_remaining !== "7:42") {
    throw new Error(`expected clock "7:42", got ${out.espn_time_remaining}`);
  }
  if (out.espn_home_score !== 102 || out.espn_away_score !== 98) {
    throw new Error(
      `expected scores 98/102 (away/home), got ${out.espn_away_score}/${out.espn_home_score}`,
    );
  }
});

Deno.test("toPublicRow keeps null live state as JSON null, never dropped or stringified", () => {
  const out = toPublicRow(row({})); // all four live-state fields null
  for (const key of [
    "espn_period",
    "espn_time_remaining",
    "espn_home_score",
    "espn_away_score",
  ] as const) {
    if (!(key in out)) throw new Error(`expected key ${key} present with null value`);
    if (out[key] !== null) throw new Error(`expected ${key} null, got ${String(out[key])}`);
  }
  const serialized = JSON.stringify(out);
  if (serialized.includes("undefined") || serialized.includes("NaN")) {
    throw new Error(`serialized row contains placeholder text: ${serialized}`);
  }
  if (!serialized.includes('"espn_period":null')) {
    throw new Error(`expected explicit null in JSON, got ${serialized}`);
  }
});

Deno.test("toPublicRow rounds whale volumes to at most 2 decimals (HIP-77)", () => {
  // The edge function never aggregates over whale_trades at request time;
  // it serves the stored columns rounded to 2dp. Post-migration rows are
  // already 2dp — the rounding covers any row written before the HIP-77
  // migration ran. 12500.567 -> 12500.57; 300.25 passes through.
  const out = toPublicRow(row({ whale_home_volume: 12500.567, whale_away_volume: 300.25 }));
  if (out.whale_home_volume !== 12500.57) {
    throw new Error(`expected whale_home_volume 12500.57, got ${out.whale_home_volume}`);
  }
  if (out.whale_away_volume !== 300.25) {
    throw new Error(`expected whale_away_volume 300.25, got ${out.whale_away_volume}`);
  }
  // A never-backfilled row (column defaults) serves 0 / 0, not null/undefined.
  const zeroed = toPublicRow(row({}));
  if (zeroed.whale_home_volume !== 0 || zeroed.whale_away_volume !== 0) {
    throw new Error(
      `expected default 0/0 volumes, got ${zeroed.whale_home_volume}/${zeroed.whale_away_volume}`,
    );
  }
  const serialized = JSON.stringify(zeroed);
  if (!serialized.includes('"whale_home_volume":0')) {
    throw new Error(`expected explicit 0 in JSON, got ${serialized}`);
  }
});

Deno.test("filterEvents: active tab ignores live-state fields (filtering unchanged)", () => {
  const live = row({
    event_ticker: "LIVE",
    espn_status: "STATUS_IN_PROGRESS",
    espn_period: 3,
    espn_time_remaining: "5:32",
    espn_home_score: 102,
    espn_away_score: 98,
  });
  const final = row({
    event_ticker: "FINAL",
    espn_status: "STATUS_FINAL",
    espn_period: 4,
    espn_time_remaining: "0:00",
    espn_home_score: 110,
    espn_away_score: 105,
  });
  const tickers = filterEvents([live, final], "NBA", "active", NOW).map((r) => r.event_ticker);
  if (tickers.join(",") !== "LIVE") {
    throw new Error(`expected active [LIVE] regardless of live state, got [${tickers.join(",")}]`);
  }
});

/* ================= method handling ================= */

Deno.test("unsupported methods return 405 with the Allow header", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/kalshi-events", { method }),
    );
    if (res.status !== 405) {
      throw new Error(`expected 405 for ${method}, got ${res.status}`);
    }
    if (res.headers.get("Allow") !== "GET, OPTIONS") {
      throw new Error(`expected Allow: GET, OPTIONS, got ${res.headers.get("Allow")}`);
    }
  }
});

/* ================= CORS ================= */

Deno.test("preflight from the app origin gets 204 plus ACAO, methods and headers", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/kalshi-events", {
        method: "OPTIONS",
        headers: {
          Origin: ORIGIN,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "authorization",
        },
      }),
    );
    if (res.status !== 204) {
      throw new Error(`expected 204 preflight, got ${res.status}`);
    }
    if (res.headers.get("Access-Control-Allow-Origin") !== ORIGIN) {
      throw new Error(
        `expected ACAO ${ORIGIN}, got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
    }
    const methods = res.headers.get("Access-Control-Allow-Methods") ?? "";
    if (!methods.includes("GET")) {
      throw new Error(`expected Allow-Methods to include GET, got "${methods}"`);
    }
    const allowHeaders = res.headers.get("Access-Control-Allow-Headers") ?? "";
    if (!allowHeaders.toLowerCase().includes("authorization")) {
      throw new Error(`expected Allow-Headers to include authorization, got "${allowHeaders}"`);
    }
  });
});

Deno.test("requests from a non-allowlisted origin get no ACAO header", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/kalshi-events", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "GET" },
      }),
    );
    if (res.headers.has("Access-Control-Allow-Origin")) {
      throw new Error(
        `expected no ACAO for evil.example, got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
    }
  });
});

Deno.test("preflight with KALSHI_EVENTS_ALLOWED_ORIGINS unset fails closed (no ACAO)", async () => {
  await withOrigins(undefined, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/kalshi-events", {
        method: "OPTIONS",
        headers: { Origin: ORIGIN, "Access-Control-Request-Method": "GET" },
      }),
    );
    if (res.headers.has("Access-Control-Allow-Origin")) {
      throw new Error(
        `expected fail-closed (no ACAO), got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
    }
  });
});

/* ================= query params ================= */

Deno.test("missing or invalid league/tab params return 400", async () => {
  const urls = [
    "https://example.supabase.co/functions/v1/kalshi-events", // both missing
    "https://example.supabase.co/functions/v1/kalshi-events?league=NBA", // tab missing
    "https://example.supabase.co/functions/v1/kalshi-events?tab=active", // league missing
    "https://example.supabase.co/functions/v1/kalshi-events?league=MLB&tab=active", // bad league
    "https://example.supabase.co/functions/v1/kalshi-events?league=nba&tab=active", // case-sensitive
    "https://example.supabase.co/functions/v1/kalshi-events?league=NBA&tab=upcoming", // bad tab
  ];
  for (const url of urls) {
    const res = await handler(new Request(url));
    if (res.status !== 400) {
      throw new Error(`expected 400 for ${url}, got ${res.status}`);
    }
  }
});

Deno.test("GET with SUPABASE env unset returns 500 and logs the missing var names", async () => {
  const envKeys = ["SUPABASE_URL", "SUPABASE_ANON_KEY"];
  const previous = envKeys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.delete("SUPABASE_URL");
  Deno.env.delete("SUPABASE_ANON_KEY");

  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/kalshi-events?league=NBA&tab=active"),
    );
    if (res.status !== 500) {
      throw new Error(`expected 500, got ${res.status}`);
    }
    const body = await res.json();
    if (body.error !== "server misconfigured") {
      throw new Error(`expected "server misconfigured" body, got ${JSON.stringify(body)}`);
    }
    const line = logged.find((l) => l.includes("missing required env var"));
    if (!line || !line.includes("SUPABASE_URL") || !line.includes("SUPABASE_ANON_KEY")) {
      throw new Error(
        `expected a log line naming SUPABASE_URL and SUPABASE_ANON_KEY, got ${JSON.stringify(logged)}`,
      );
    }
  } finally {
    console.error = originalError;
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});

/* ================= gzip (HIP-99) ================= */

const GZIP_URL = "https://example.supabase.co/functions/v1/kalshi-events?league=NBA&tab=active";
const BIG_PAYLOAD = { data: "x".repeat(2048) };

async function gunzipText(res: Response): Promise<string> {
  const stream = res.body!.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

Deno.test("HIP-99: json gzips a >=1KB body when the client accepts gzip, and gunzip is byte-identical", async () => {
  const gz = await json(
    BIG_PAYLOAD,
    200,
    new Request(GZIP_URL, { headers: { "Accept-Encoding": "gzip" } }),
  );
  if (gz.headers.get("Content-Encoding") !== "gzip") {
    throw new Error(`expected Content-Encoding: gzip, got ${gz.headers.get("Content-Encoding")}`);
  }
  if (!(gz.headers.get("Vary") ?? "").includes("Accept-Encoding")) {
    throw new Error(`expected Vary to include Accept-Encoding, got ${gz.headers.get("Vary")}`);
  }
  if (gz.headers.get("Content-Type") !== "application/json") {
    throw new Error(`expected Content-Type preserved, got ${gz.headers.get("Content-Type")}`);
  }
  const plain = await json(BIG_PAYLOAD, 200, new Request(GZIP_URL));
  if (plain.headers.has("Content-Encoding")) {
    throw new Error("expected no Content-Encoding without Accept-Encoding");
  }
  const [gunzipped, plainText] = await Promise.all([gunzipText(gz), plain.text()]);
  if (gunzipped !== plainText) {
    throw new Error("expected gunzipped body to equal the uncompressed body");
  }
});

Deno.test("HIP-99: json leaves a <1KB body uncompressed even with Accept-Encoding: gzip", async () => {
  const res = await json(
    { ok: true },
    200,
    new Request(GZIP_URL, { headers: { "Accept-Encoding": "gzip" } }),
  );
  if (res.headers.has("Content-Encoding")) {
    throw new Error(`expected no Content-Encoding under 1KB, got ${res.headers.get("Content-Encoding")}`);
  }
  if (res.headers.has("Vary")) {
    throw new Error(`expected headers untouched under 1KB, got Vary: ${res.headers.get("Vary")}`);
  }
  if (await res.text() !== JSON.stringify({ ok: true })) {
    throw new Error("expected the plain small body");
  }
});

Deno.test("HIP-99: json merges Vary: Accept-Encoding with the CORS Vary: Origin, ACAO unchanged", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await json(
      BIG_PAYLOAD,
      200,
      new Request(GZIP_URL, { headers: { "Accept-Encoding": "gzip", Origin: ORIGIN } }),
    );
    if (res.headers.get("Vary") !== "Origin, Accept-Encoding") {
      throw new Error(`expected Vary: Origin, Accept-Encoding, got ${res.headers.get("Vary")}`);
    }
    if (res.headers.get("Access-Control-Allow-Origin") !== ORIGIN) {
      throw new Error(
        `expected ACAO ${ORIGIN} unchanged, got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
    }
    await res.body!.cancel(); // drain
  });
});
