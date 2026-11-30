// Behavioral tests for the /kalshi-events edge function: method handling,
// fail-closed CORS, query-param validation, and the pure filterEvents rule
// (league equality; active = not STATUS_FINAL; finished = STATUS_FINAL with
// a scheduled start inside the trailing 48h). Imports the handler from
// handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/kalshi-events/
// (--allow-env: the tests set/unset KALSHI_EVENTS_ALLOWED_ORIGINS per case.)

import { filterEvents, handler, type KalshiEventRow, toPublicRow } from "./handler.ts";

const ORIGIN = "https://www.oddsbuddy.us";
const NOW = Date.parse("2026-11-30T20:00:00Z");
const HOUR = 3600e3;

function row(overrides: Partial<KalshiEventRow>): KalshiEventRow {
  return {
    event_ticker: "KXNBAGAME-26NOV30BOSMIA",
    title: "Celtics vs Heat",
    away_team: "BOS",
    home_team: "MIA",
    espn_start_ts: new Date(NOW + 2 * HOUR).toISOString(),
    espn_status: "STATUS_SCHEDULED",
    espn_end_ts: null,
    url: "https://kalshi.com/markets/kxnbagame/kxnbagame-26nov30bosmia",
    league: "NBA",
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

/* ================= toPublicRow: response contract unchanged ================= */

Deno.test("toPublicRow emits exactly the pre-change public field set (no league)", () => {
  const out = toPublicRow(row({ league: "NBA" }));
  const keys = Object.keys(out).sort();
  const expected = [
    "away_team",
    "espn_end_ts",
    "espn_start_ts",
    "espn_status",
    "event_ticker",
    "home_team",
    "title",
    "url",
  ];
  if (keys.join(",") !== expected.join(",")) {
    throw new Error(`expected public fields [${expected.join(",")}], got [${keys.join(",")}]`);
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
