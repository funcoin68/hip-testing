// Behavioral tests for the /event-whale-trades edge function (HIP-81):
// success path (yes-normalized, ascending, chart shape), 400 on
// missing/invalid ?event=, 200 [] for unknown events and market-less events,
// method handling, fail-closed CORS keyed on WHALE_TRADES_ALLOWED_ORIGINS,
// missing-env 500, query-failure 500, unnormalizable-row skipping, and the
// 1000-row truncation warning. The DB is never touched: the handler is built
// via createEventWhaleTradesHandler with stubbed event/markets/trades
// fetchers (the league-counts testability pattern). Imports the handler from
// handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/event-whale-trades/
// (--allow-env: the tests set/unset WHALE_TRADES_ALLOWED_ORIGINS per case.)

import { createEventWhaleTradesHandler, handler } from "./handler.ts";
import type { WhaleTradeRow } from "../whale-trades/handler.ts";

const URL_ = "https://example.supabase.co/functions/v1/event-whale-trades";
const TICKER = "KXNBAGAME-26NOV24BOSMIA";

const ORIGIN = "https://www.oddsbuddy.us";

function withOrigins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("WHALE_TRADES_ALLOWED_ORIGINS");
  if (value === undefined) Deno.env.delete("WHALE_TRADES_ALLOWED_ORIGINS");
  else Deno.env.set("WHALE_TRADES_ALLOWED_ORIGINS", value);
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("WHALE_TRADES_ALLOWED_ORIGINS");
    else Deno.env.set("WHALE_TRADES_ALLOWED_ORIGINS", previous);
  });
}

// The cache-free handler still checks env before querying, so every
// success/DB test needs SUPABASE_URL / SUPABASE_ANON_KEY set — dummy values;
// the fetchers are stubbed, no DB call.
function withSupabaseEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ["SUPABASE_URL", "SUPABASE_ANON_KEY"] as const;
  const previous = keys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set("SUPABASE_URL", "https://stub.supabase.co");
  Deno.env.set("SUPABASE_ANON_KEY", "stub-anon-key");
  return fn().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  });
}

function captureError<T>(fn: () => Promise<T>): Promise<{ result: T; logged: string[] }> {
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  return fn()
    .then((result) => ({ result, logged }))
    .finally(() => {
      console.error = originalError;
    });
}

// Two real-shaped rows for KXNBAGAME-26NOV24BOSMIA (away BOS, home MIA):
// row 11 buys BOS directly (side yes), row 12 buys the BOS contract's "no"
// side — yes-normalization maps it to MIA, the complement team, keeping the
// raw taker-side price (HIP-72: the side flips, the price never does).
const ROW_AWAY_YES: WhaleTradeRow = {
  id: 11,
  market_ticker: `${TICKER}-BOS`,
  taker_outcome_side: "yes",
  count_fp: 100,
  price_dollars: 0.62,
  is_block_trade: false,
  ts_ms: 1_000,
};
const ROW_HOME_VIA_NO: WhaleTradeRow = {
  id: 12,
  market_ticker: `${TICKER}-BOS`,
  taker_outcome_side: "no",
  count_fp: 250,
  price_dollars: 0.41,
  is_block_trade: true,
  ts_ms: 2_000,
};

function stubbedHandler(overrides: {
  eventId?: number | null;
  marketIds?: number[];
  trades?: WhaleTradeRow[];
}) {
  const calls = { eventId: 0, marketIds: 0, trades: 0 };
  const h = createEventWhaleTradesHandler({
    fetchEventId: () => {
      calls.eventId += 1;
      return Promise.resolve(overrides.eventId === undefined ? 42 : overrides.eventId);
    },
    fetchMarketIds: () => {
      calls.marketIds += 1;
      return Promise.resolve(overrides.marketIds ?? [7, 8]);
    },
    fetchTrades: () => {
      calls.trades += 1;
      return Promise.resolve(overrides.trades ?? [ROW_AWAY_YES, ROW_HOME_VIA_NO]);
    },
  });
  return { h, calls };
}

/* ================= success path ================= */

Deno.test("GET ?event= returns 200 with yes-normalized trades in the chart shape, ascending", async () => {
  await withSupabaseEnv(async () => {
    const { h } = stubbedHandler({});
    const res = await h(new Request(`${URL_}?event=${TICKER}`));
    if (res.status !== 200) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    const body = await res.json();
    const expected = [
      // BOS bought on the yes side: away, 100 x $0.62 = $62, price 62¢.
      { id: "11", time: 1_000, side: "away", amount: 62, price: 62 },
      // "no" on the BOS contract normalizes to MIA (home), raw price kept.
      { id: "12", time: 2_000, side: "home", amount: 102.5, price: 41 },
    ];
    if (JSON.stringify(body) !== JSON.stringify(expected)) {
      throw new Error(
        `expected ${JSON.stringify(expected)}, got ${JSON.stringify(body)}`,
      );
    }
  });
});

Deno.test("the trades query receives exactly the market ids of the resolved event", async () => {
  await withSupabaseEnv(async () => {
    let seenEventTicker = "";
    let seenEventId = -1;
    let seenMarketIds: number[] = [];
    const h = createEventWhaleTradesHandler({
      fetchEventId: (_url, _key, ticker) => {
        seenEventTicker = ticker;
        return Promise.resolve(42);
      },
      fetchMarketIds: (_url, _key, eventId) => {
        seenEventId = eventId;
        return Promise.resolve([7, 8]);
      },
      fetchTrades: (_url, _key, marketIds) => {
        seenMarketIds = marketIds;
        return Promise.resolve([]);
      },
    });
    const res = await h(new Request(`${URL_}?event=${TICKER}`));
    if (res.status !== 200) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    if (seenEventTicker !== TICKER || seenEventId !== 42) {
      throw new Error(
        `expected ticker ${TICKER} -> event 42, got ${seenEventTicker} -> ${seenEventId}`,
      );
    }
    if (JSON.stringify(seenMarketIds) !== JSON.stringify([7, 8])) {
      throw new Error(`expected market ids [7,8], got ${JSON.stringify(seenMarketIds)}`);
    }
  });
});

/* ================= 400: missing/invalid event param ================= */

Deno.test("missing or invalid ?event= returns 400 without touching the DB", async () => {
  await withSupabaseEnv(async () => {
    const { h, calls } = stubbedHandler({});
    const bad = [
      URL_, // missing
      `${URL_}?event=`, // empty
      `${URL_}?event=kxnbagame-26nov24bosmia`, // lowercase
      `${URL_}?event=KXNBAGAME`, // no game segment
      `${URL_}?event=KXNBAGAME-26NOV24BOSMIA' OR '1'='1`, // injection attempt
      `${URL_}?event=KXNBAGAME%25`, // LIKE wildcard
    ];
    for (const url of bad) {
      const res = await h(new Request(url));
      if (res.status !== 400) {
        throw new Error(`expected 400 for ${url}, got ${res.status}`);
      }
    }
    if (calls.eventId + calls.marketIds + calls.trades !== 0) {
      throw new Error(`expected no DB calls on 400, got ${JSON.stringify(calls)}`);
    }
  });
});

/* ================= 200 []: unknown event / no markets ================= */

Deno.test("an unknown event returns 200 with an empty trades list", async () => {
  await withSupabaseEnv(async () => {
    const { h, calls } = stubbedHandler({ eventId: null });
    const res = await h(new Request(`${URL_}?event=${TICKER}`));
    if (res.status !== 200) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    const body = await res.json();
    if (JSON.stringify(body) !== "[]") {
      throw new Error(`expected [], got ${JSON.stringify(body)}`);
    }
    if (calls.marketIds !== 0 || calls.trades !== 0) {
      throw new Error(`expected the lookup chain to stop at the missing event, got ${JSON.stringify(calls)}`);
    }
  });
});

Deno.test("an event with no markets returns 200 [] without querying trades", async () => {
  await withSupabaseEnv(async () => {
    const { h, calls } = stubbedHandler({ marketIds: [] });
    const res = await h(new Request(`${URL_}?event=${TICKER}`));
    if (res.status !== 200) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    const body = await res.json();
    if (JSON.stringify(body) !== "[]") {
      throw new Error(`expected [], got ${JSON.stringify(body)}`);
    }
    if (calls.trades !== 0) {
      throw new Error("expected no trades query for an empty market id list");
    }
  });
});

/* ================= method handling ================= */

Deno.test("unsupported methods return 405 with the Allow header", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await handler(new Request(URL_, { method }));
    if (res.status !== 405) {
      throw new Error(`expected 405 for ${method}, got ${res.status}`);
    }
    if (res.headers.get("Allow") !== "GET, OPTIONS") {
      throw new Error(`expected Allow: GET, OPTIONS, got ${res.headers.get("Allow")}`);
    }
  }
});

/* ================= CORS (WHALE_TRADES_ALLOWED_ORIGINS, fail closed) ================= */

Deno.test("preflight from an allowlisted origin gets 204 plus ACAO echoing that origin", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request(URL_, {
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
  });
});

Deno.test("preflight with WHALE_TRADES_ALLOWED_ORIGINS unset fails closed (no ACAO)", async () => {
  await withOrigins(undefined, async () => {
    const res = await handler(
      new Request(URL_, {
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

/* ================= misconfiguration / failures ================= */

Deno.test("GET with SUPABASE env unset returns 500 and logs the missing var names", async () => {
  const envKeys = ["SUPABASE_URL", "SUPABASE_ANON_KEY"];
  const previous = envKeys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.delete("SUPABASE_URL");
  Deno.env.delete("SUPABASE_ANON_KEY");
  try {
    const { result: res, logged } = await captureError(() =>
      handler(new Request(`${URL_}?event=${TICKER}`))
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
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
});

Deno.test("a failed query returns 500, logs the failure, and serves no partial data", async () => {
  await withSupabaseEnv(async () => {
    const h = createEventWhaleTradesHandler({
      fetchEventId: () => Promise.resolve(42),
      fetchMarketIds: () => Promise.resolve([7]),
      fetchTrades: () => Promise.reject(new Error("db down")),
    });
    const { result: res, logged } = await captureError(() =>
      h(new Request(`${URL_}?event=${TICKER}`))
    );
    if (res.status !== 500) {
      throw new Error(`expected 500, got ${res.status}`);
    }
    const body = await res.json();
    if (body.error !== "failed to load whale trades") {
      throw new Error(`expected the failure body, got ${JSON.stringify(body)}`);
    }
    if (!logged.some((l) => l.includes("event-whale-trades query failed"))) {
      throw new Error(`expected a failure log line, got ${JSON.stringify(logged)}`);
    }
  });
});

Deno.test("an unnormalizable row is skipped and logged, never fatal to the response", async () => {
  await withSupabaseEnv(async () => {
    const bad: WhaleTradeRow = {
      ...ROW_AWAY_YES,
      id: 13,
      market_ticker: "NOT-A-REAL-TICKER",
    };
    const { h } = stubbedHandler({ trades: [ROW_AWAY_YES, bad, ROW_HOME_VIA_NO] });
    const { result: res, logged } = await captureError(() =>
      h(new Request(`${URL_}?event=${TICKER}`))
    );
    if (res.status !== 200) {
      throw new Error(`expected 200, got ${res.status}`);
    }
    const body = await res.json();
    if (body.length !== 2 || body.some((t: { id: string }) => t.id === "13")) {
      throw new Error(`expected the bad row skipped, got ${JSON.stringify(body)}`);
    }
    if (!logged.some((l) => l.includes("skipping whale trade id=13"))) {
      throw new Error(`expected a skip log line, got ${JSON.stringify(logged)}`);
    }
  });
});

Deno.test("a response at the 1000-row PostgREST cap is warned as truncated", async () => {
  await withSupabaseEnv(async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ ...ROW_AWAY_YES, id: i + 1 }));
    const { h } = stubbedHandler({ trades: rows });
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(" "));
    };
    try {
      const res = await h(new Request(`${URL_}?event=${TICKER}`));
      if (res.status !== 200) {
        throw new Error(`expected 200, got ${res.status}`);
      }
      const body = await res.json();
      if (body.length !== 1000) {
        throw new Error(`expected all 1000 rows served, got ${body.length}`);
      }
      if (!warns.some((l) => l.includes("truncated"))) {
        throw new Error(`expected a truncation warning, got ${JSON.stringify(warns)}`);
      }
    } finally {
      console.warn = originalWarn;
    }
  });
});

/* ================= gzip (HIP-99) ================= */

async function gunzipText(res: Response): Promise<string> {
  const stream = res.body!.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

// 20 real-shaped rows: the serialized trade list is ~1.3KB, over the 1KB
// compression threshold.
const MANY_ROWS: WhaleTradeRow[] = Array.from({ length: 20 }, (_, i) => ({
  ...ROW_AWAY_YES,
  id: i + 1,
  ts_ms: 1_000 + i,
}));

Deno.test("HIP-99: a >=1KB body with Accept-Encoding: gzip is gzipped and gunzips byte-identically to the plain response", async () => {
  await withSupabaseEnv(async () => {
    const { h } = stubbedHandler({ trades: MANY_ROWS });
    const gz = await h(
      new Request(`${URL_}?event=${TICKER}`, { headers: { "Accept-Encoding": "gzip" } }),
    );
    if (gz.status !== 200) {
      throw new Error(`expected 200, got ${gz.status}`);
    }
    if (gz.headers.get("Content-Encoding") !== "gzip") {
      throw new Error(`expected Content-Encoding: gzip, got ${gz.headers.get("Content-Encoding")}`);
    }
    if (!(gz.headers.get("Vary") ?? "").includes("Accept-Encoding")) {
      throw new Error(`expected Vary to include Accept-Encoding, got ${gz.headers.get("Vary")}`);
    }
    const plain = await h(new Request(`${URL_}?event=${TICKER}`));
    if (plain.headers.has("Content-Encoding")) {
      throw new Error("expected no Content-Encoding without Accept-Encoding");
    }
    const [gunzipped, plainText] = await Promise.all([gunzipText(gz), plain.text()]);
    if (gunzipped !== plainText) {
      throw new Error("expected gunzipped body to equal the uncompressed body");
    }
  });
});

Deno.test("HIP-99: a >=1KB body without Accept-Encoding is served plain", async () => {
  await withSupabaseEnv(async () => {
    const { h } = stubbedHandler({ trades: MANY_ROWS });
    const res = await h(new Request(`${URL_}?event=${TICKER}`));
    if (res.headers.has("Content-Encoding")) {
      throw new Error(`expected no Content-Encoding, got ${res.headers.get("Content-Encoding")}`);
    }
    const body = await res.json();
    if (!Array.isArray(body) || body.length !== 20) {
      throw new Error(`expected the plain 20-trade body, got ${JSON.stringify(body).slice(0, 120)}`);
    }
  });
});

Deno.test("HIP-99: a <1KB body is uncompressed even when the client accepts gzip", async () => {
  await withSupabaseEnv(async () => {
    const { h } = stubbedHandler({ trades: [] }); // "[]" is 2 bytes
    const res = await h(
      new Request(`${URL_}?event=${TICKER}`, { headers: { "Accept-Encoding": "gzip" } }),
    );
    if (res.headers.has("Content-Encoding")) {
      throw new Error(`expected no Content-Encoding under 1KB, got ${res.headers.get("Content-Encoding")}`);
    }
    if (await res.text() !== "[]") {
      throw new Error("expected the plain empty-trades body");
    }
  });
});

Deno.test("HIP-99: an allowlisted origin keeps ACAO and gains Vary: Origin, Accept-Encoding", async () => {
  await withSupabaseEnv(() =>
    withOrigins(ORIGIN, async () => {
      const { h } = stubbedHandler({ trades: MANY_ROWS });
      const res = await h(
        new Request(`${URL_}?event=${TICKER}`, {
          headers: { "Accept-Encoding": "gzip", Origin: ORIGIN },
        }),
      );
      if (res.headers.get("Access-Control-Allow-Origin") !== ORIGIN) {
        throw new Error(
          `expected ACAO ${ORIGIN} unchanged, got ${res.headers.get("Access-Control-Allow-Origin")}`,
        );
      }
      if (res.headers.get("Vary") !== "Origin, Accept-Encoding") {
        throw new Error(`expected Vary: Origin, Accept-Encoding, got ${res.headers.get("Vary")}`);
      }
      if (res.headers.get("Content-Encoding") !== "gzip") {
        throw new Error(`expected Content-Encoding: gzip, got ${res.headers.get("Content-Encoding")}`);
      }
      await res.body!.cancel(); // drain
    })
  );
});
