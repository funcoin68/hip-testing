// Behavioral tests for the /earnings-events edge function: method handling,
// fail-closed CORS, the pure toPublicEvents shaping (event ordering, NULL
// event_date exclusion, per-market whale volume, raw-side trade shaping),
// and the handler flow over injected DB seams. Imports the handler from
// handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/earnings-events/
// (--allow-env: the tests set/unset EARNINGS_EVENTS_ALLOWED_ORIGINS per case.)

import {
  createEarningsEventsHandler,
  type EarningsEventRow,
  type EarningsMarketRow,
  type EarningsTradeRow,
  handler,
  toPublicEvents,
} from "./handler.ts";

const ORIGIN = "https://www.oddsbuddy.us";

function event(overrides: Partial<EarningsEventRow>): EarningsEventRow {
  return {
    id: 1,
    event_ticker: "KXEARNINGSMENTIONNVDA-27FEB24",
    title: "What will NVIDIA say during their next earnings call?",
    url: "https://kalshi.com/markets/kxearningsmention/kxearningsmentionnvda-27feb24",
    event_date: "2027-02-24",
    company_ticker: "NVDA",
    ...overrides,
  };
}

function market(overrides: Partial<EarningsMarketRow>): EarningsMarketRow {
  return {
    id: 11,
    event_id: 1,
    market_ticker: "KXEARNINGSMENTIONNVDA-27FEB24-TSMC",
    title: "Will NVIDIA say TSMC?",
    ...overrides,
  };
}

function trade(overrides: Partial<EarningsTradeRow>): EarningsTradeRow {
  return {
    id: 101,
    kalshi_market_id: 11,
    taker_outcome_side: "yes",
    count_fp: 3000,
    price_dollars: 0.37,
    ts_ms: 1732492800000,
    ...overrides,
  };
}

function withOrigins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("EARNINGS_EVENTS_ALLOWED_ORIGINS");
  if (value === undefined) Deno.env.delete("EARNINGS_EVENTS_ALLOWED_ORIGINS");
  else Deno.env.set("EARNINGS_EVENTS_ALLOWED_ORIGINS", value);
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("EARNINGS_EVENTS_ALLOWED_ORIGINS");
    else Deno.env.set("EARNINGS_EVENTS_ALLOWED_ORIGINS", previous);
  });
}

function withSupabaseEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ["SUPABASE_URL", "SUPABASE_ANON_KEY"];
  const previous = keys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set("SUPABASE_URL", "https://example.supabase.co");
  Deno.env.set("SUPABASE_ANON_KEY", "anon-test-key");
  return fn().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  });
}

/* ================= toPublicEvents: shaping ================= */

Deno.test("toPublicEvents: per-market volume is the sum of its own trades, rounded 2dp", () => {
  const { events } = toPublicEvents(
    [event({})],
    [market({}), market({ id: 12, market_ticker: "KXEARNINGSMENTIONNVDA-27FEB24-ELON" })],
    [
      trade({}), // 3000 x 0.37 = 1110
      trade({ id: 102, count_fp: 100, price_dollars: 0.37 }), // 37 -> volume 1147
      trade({ id: 103, kalshi_market_id: 12, count_fp: 123.456, price_dollars: 0.37 }),
    ],
  );
  if (events.length !== 1) throw new Error(`expected 1 event, got ${events.length}`);
  const [tsmc, elon] = events[0].markets;
  if (tsmc.whale_volume !== 1147) {
    throw new Error(`expected TSMC volume 1147, got ${tsmc.whale_volume}`);
  }
  if (elon.whale_volume !== 45.68) {
    // 123.456 x 0.37 = 45.67872 -> 45.68; an event-level aggregate would
    // never produce this per-market split.
    throw new Error(`expected ELON volume 45.68, got ${elon.whale_volume}`);
  }
  if (events[0].company_ticker !== "NVDA" || events[0].event_date !== "2027-02-24") {
    throw new Error(`expected NVDA/2027-02-24, got ${JSON.stringify(events[0])}`);
  }
});

Deno.test("toPublicEvents: a market with zero trades serves whale_volume 0 and trades []", () => {
  const { events } = toPublicEvents([event({})], [market({})], []);
  const only = events[0].markets[0];
  if (only.whale_volume !== 0) throw new Error(`expected volume 0, got ${only.whale_volume}`);
  if (only.trades.length !== 0) throw new Error(`expected no trades, got ${only.trades.length}`);
});

Deno.test("toPublicEvents: trades carry the RAW taker side, epoch-ms time, cents price, 2dp amount", () => {
  const { events } = toPublicEvents(
    [event({})],
    [market({})],
    [trade({ taker_outcome_side: "no", count_fp: 123.456, price_dollars: 0.37 })],
  );
  const t = events[0].markets[0].trades[0];
  if (t.side !== "no") throw new Error(`expected raw side "no" (never normalized), got ${t.side}`);
  if (t.time !== 1732492800000) throw new Error(`expected epoch ms time, got ${t.time}`);
  if (t.price !== 37) throw new Error(`expected 37 cents, got ${t.price}`);
  if (t.amount !== 45.68) throw new Error(`expected amount 45.68, got ${t.amount}`);
  if (t.id !== "101") throw new Error(`expected string id, got ${t.id}`);
});

Deno.test("toPublicEvents: events sort by event_date ascending with ticker tiebreak", () => {
  const { events } = toPublicEvents(
    [
      event({ id: 3, event_ticker: "KXEARNINGSMENTIONJPM-27JAN14", event_date: "2027-01-14" }),
      event({ id: 2, event_ticker: "KXEARNINGSMENTIONNVDA-27FEB24", event_date: "2027-02-24" }),
      event({ id: 1, event_ticker: "KXEARNINGSMENTIONAAL-27JAN28", event_date: "2027-01-28" }),
    ],
    [],
    [],
  );
  const tickers = events.map((e) => e.event_ticker);
  const expected = [
    "KXEARNINGSMENTIONJPM-27JAN14",
    "KXEARNINGSMENTIONAAL-27JAN28",
    "KXEARNINGSMENTIONNVDA-27FEB24",
  ];
  if (tickers.join(",") !== expected.join(",")) {
    throw new Error(`expected [${expected.join(",")}], got [${tickers.join(",")}]`);
  }
});

Deno.test("toPublicEvents: NULL event_date rows are excluded and counted, never silently dropped", () => {
  const { events, skippedNoDate } = toPublicEvents(
    [
      event({ id: 1, event_ticker: "KXEARNINGSMENTIONNVDA-SPECIAL", event_date: null }),
      event({ id: 2 }),
    ],
    [],
    [],
  );
  if (events.length !== 1 || events[0].event_ticker !== "KXEARNINGSMENTIONNVDA-27FEB24") {
    throw new Error(`expected only the dated event, got ${JSON.stringify(events)}`);
  }
  if (skippedNoDate !== 1) throw new Error(`expected skippedNoDate 1, got ${skippedNoDate}`);
});

Deno.test("toPublicEvents: an unknown taker side is skipped with a log, never guessed or fatal", () => {
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    const { events } = toPublicEvents(
      [event({})],
      [market({})],
      [trade({ id: 101 }), trade({ id: 102, taker_outcome_side: "bogus" })],
    );
    const trades = events[0].markets[0].trades;
    if (trades.length !== 1 || trades[0].id !== "101") {
      throw new Error(`expected only the valid trade, got ${JSON.stringify(trades)}`);
    }
    if (!logged.some((l) => l.includes("102"))) {
      throw new Error(`expected a log line naming trade 102, got ${JSON.stringify(logged)}`);
    }
  } finally {
    console.error = originalError;
  }
});

/* ================= method handling ================= */

Deno.test("unsupported methods return 405 with the Allow header", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/earnings-events", { method }),
    );
    if (res.status !== 405) throw new Error(`expected 405 for ${method}, got ${res.status}`);
    if (res.headers.get("Allow") !== "GET, OPTIONS") {
      throw new Error(`expected Allow: GET, OPTIONS, got ${res.headers.get("Allow")}`);
    }
  }
});

/* ================= CORS ================= */

Deno.test("preflight from the app origin gets 204 plus ACAO, methods and headers", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/earnings-events", {
        method: "OPTIONS",
        headers: {
          Origin: ORIGIN,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "authorization",
        },
      }),
    );
    if (res.status !== 204) throw new Error(`expected 204 preflight, got ${res.status}`);
    if (res.headers.get("Access-Control-Allow-Origin") !== ORIGIN) {
      throw new Error(
        `expected ACAO ${ORIGIN}, got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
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
      new Request("https://example.supabase.co/functions/v1/earnings-events", {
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

Deno.test("preflight with EARNINGS_EVENTS_ALLOWED_ORIGINS unset fails closed (no ACAO)", async () => {
  await withOrigins(undefined, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/earnings-events", {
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

/* ================= handler flow over injected seams ================= */

Deno.test("GET with SUPABASE env unset returns 500 and logs the missing var names", async () => {
  const envKeys = ["SUPABASE_URL", "SUPABASE_ANON_KEY"];
  const previous = envKeys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.delete("SUPABASE_URL");
  Deno.env.delete("SUPABASE_ANON_KEY");
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/earnings-events"),
    );
    if (res.status !== 500) throw new Error(`expected 500, got ${res.status}`);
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

Deno.test("handler serves events with nested per-market trades over the injected seams", async () => {
  await withSupabaseEnv(async () => {
    const seam = createEarningsEventsHandler({
      fetchEvents: () => Promise.resolve([event({})]),
      fetchMarkets: (_url, _key, eventIds) => {
        if (eventIds.join(",") !== "1") throw new Error(`unexpected event ids ${eventIds}`);
        return Promise.resolve([market({})]);
      },
      fetchTrades: (_url, _key, marketIds) => {
        if (marketIds.join(",") !== "11") throw new Error(`unexpected market ids ${marketIds}`);
        return Promise.resolve([trade({})]);
      },
    });
    const res = await seam(
      new Request("https://example.supabase.co/functions/v1/earnings-events"),
    );
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}`);
    const body = await res.json();
    if (body.length !== 1) throw new Error(`expected 1 event, got ${JSON.stringify(body)}`);
    const e = body[0];
    if (e.company_ticker !== "NVDA" || e.event_date !== "2027-02-24") {
      throw new Error(`expected NVDA/2027-02-24, got ${JSON.stringify(e)}`);
    }
    if (e.markets.length !== 1 || e.markets[0].whale_volume !== 1110) {
      throw new Error(`expected one market with volume 1110, got ${JSON.stringify(e.markets)}`);
    }
    if (e.markets[0].trades[0].side !== "yes" || e.markets[0].trades[0].amount !== 1110) {
      throw new Error(`unexpected trade shape ${JSON.stringify(e.markets[0].trades)}`);
    }
    if ("whale_home_volume" in e || "away_team" in e || "espn_status" in e) {
      throw new Error(`sports fields must not leak into the earnings payload: ${JSON.stringify(e)}`);
    }
  });
});

Deno.test("handler: an empty earnings table serves 200 [] without touching markets/trades", async () => {
  await withSupabaseEnv(async () => {
    let queried = false;
    const seam = createEarningsEventsHandler({
      fetchEvents: () => Promise.resolve([]),
      fetchMarkets: () => {
        queried = true;
        return Promise.resolve([]);
      },
      fetchTrades: () => {
        queried = true;
        return Promise.resolve([]);
      },
    });
    const res = await seam(
      new Request("https://example.supabase.co/functions/v1/earnings-events"),
    );
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body) || body.length !== 0) {
      throw new Error(`expected [], got ${JSON.stringify(body)}`);
    }
    if (queried) throw new Error("markets/trades must not be queried for an empty event list");
  });
});

Deno.test("handler: a NULL event_date row is excluded with a visible count", async () => {
  await withSupabaseEnv(async () => {
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    try {
      const seam = createEarningsEventsHandler({
        fetchEvents: () =>
          Promise.resolve([
            event({ id: 1, event_ticker: "KXEARNINGSMENTIONNVDA-BAD", event_date: null }),
            event({ id: 2 }),
          ]),
        fetchMarkets: () => Promise.resolve([]),
        fetchTrades: () => Promise.resolve([]),
      });
      const res = await seam(
        new Request("https://example.supabase.co/functions/v1/earnings-events"),
      );
      const body = await res.json();
      if (body.length !== 1) throw new Error(`expected 1 served event, got ${JSON.stringify(body)}`);
      if (!logged.some((l) => l.includes("excluded 1 event(s) with NULL event_date"))) {
        throw new Error(`expected a visible exclusion count, got ${JSON.stringify(logged)}`);
      }
    } finally {
      console.error = originalError;
    }
  });
});

Deno.test("handler: a DB seam failure maps to 500, never a hung or empty-200 response", async () => {
  await withSupabaseEnv(async () => {
    const seam = createEarningsEventsHandler({
      fetchEvents: () => Promise.reject(new Error("postgrest down")),
    });
    const res = await seam(
      new Request("https://example.supabase.co/functions/v1/earnings-events"),
    );
    if (res.status !== 500) throw new Error(`expected 500, got ${res.status}`);
    const body = await res.json();
    if (body.error !== "failed to load earnings events") {
      throw new Error(`unexpected error body ${JSON.stringify(body)}`);
    }
  });
});
