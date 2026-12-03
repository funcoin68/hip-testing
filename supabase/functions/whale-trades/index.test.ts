// Behavioral tests for the /whale-trades edge function: the yes-normalization
// rule (both sides), method handling, and the fail-closed CORS policy.
// Imports the handler from handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/whale-trades/
// (--allow-env: the tests set/unset WHALE_TRADES_ALLOWED_ORIGINS per case.)

import { handler, json, normalizeWhaleTrade, type WhaleTradeRow } from "./handler.ts";

const ORIGIN = "https://www.oddsbuddy.us";

function row(overrides: Partial<WhaleTradeRow>): WhaleTradeRow {
  return {
    id: 7,
    market_ticker: "KXNBAGAME-26NOV24BOSMIA-BOS",
    taker_outcome_side: "yes",
    count_fp: 3000,
    price_dollars: 0.89,
    is_block_trade: false,
    ts_ms: 1732492800000,
    ...overrides,
  };
}

function withOrigins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("WHALE_TRADES_ALLOWED_ORIGINS");
  if (value === undefined) Deno.env.delete("WHALE_TRADES_ALLOWED_ORIGINS");
  else Deno.env.set("WHALE_TRADES_ALLOWED_ORIGINS", value);
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("WHALE_TRADES_ALLOWED_ORIGINS");
    else Deno.env.set("WHALE_TRADES_ALLOWED_ORIGINS", previous);
  });
}

Deno.test("normalize: side=yes passes the YES code and price through", () => {
  const trade = normalizeWhaleTrade(row({}));
  if (trade.outcome !== "BOS") {
    throw new Error(`expected outcome BOS, got ${trade.outcome}`);
  }
  if (trade.price !== 0.89) {
    throw new Error(`expected price 0.89, got ${trade.price}`);
  }
  if (trade.away !== "BOS" || trade.home !== "MIA") {
    throw new Error(`expected BOS @ MIA, got ${trade.away} @ ${trade.home}`);
  }
  if (trade.notional_dollars !== 2670) {
    throw new Error(`expected notional 2670, got ${trade.notional_dollars}`);
  }
  if (trade.id !== 7 || trade.ts_ms !== 1732492800000) {
    throw new Error("id/ts_ms must pass through unchanged");
  }
});

Deno.test("normalize: side=no maps to the complement outcome at the raw price (AC fixture)", () => {
  // Stored trade: side=no, price_dollars=0.37 on KXNFLGAME-26NOV30CARTB-CAR
  // -> complement outcome TB at the raw taker-side price 0.37 (HIP-72).
  const trade = normalizeWhaleTrade(
    row({
      market_ticker: "KXNFLGAME-26NOV30CARTB-CAR",
      taker_outcome_side: "no",
      count_fp: 8000,
      price_dollars: 0.37,
      is_block_trade: true,
    }),
  );
  if (trade.outcome !== "TB") {
    throw new Error(`expected complement outcome TB, got ${trade.outcome}`);
  }
  if (trade.price !== 0.37) {
    throw new Error(`expected raw price 0.37, got ${trade.price}`);
  }
  if (trade.away !== "CAR" || trade.home !== "TB") {
    throw new Error(`expected CAR @ TB, got ${trade.away} @ ${trade.home}`);
  }
  if (trade.notional_dollars !== 2960) {
    throw new Error(`expected notional 2960 (8000 x 0.37 taker-side), got ${trade.notional_dollars}`);
  }
  if (trade.is_block_trade !== true) {
    throw new Error("is_block_trade must pass through unchanged");
  }
});

Deno.test("normalize: side=no on a home YES code complements to away", () => {
  const trade = normalizeWhaleTrade(
    row({ market_ticker: "KXNBAGAME-26NOV24BOSMIA-MIA", taker_outcome_side: "no", price_dollars: 0.4 }),
  );
  if (trade.outcome !== "BOS" || trade.price !== 0.4) {
    throw new Error(`expected BOS @ 0.4 (raw price), got ${trade.outcome} @ ${trade.price}`);
  }
});

Deno.test("normalize: CFB market tickers normalize yes and no sides (HIP-88)", () => {
  const yes = normalizeWhaleTrade(row({ market_ticker: "KXNCAAFGAME-26DEC05TEXUGA-TEX" }));
  if (yes.away !== "TEX" || yes.home !== "UGA" || yes.outcome !== "TEX") {
    throw new Error(`expected TEX@UGA outcome TEX, got ${JSON.stringify(yes)}`);
  }
  if (yes.price !== 0.89) {
    throw new Error(`expected the raw taker-side price 0.89, got ${yes.price}`);
  }
  const no = normalizeWhaleTrade(
    row({ market_ticker: "KXNCAAFGAME-26DEC05NAUSDAK-SDAK", taker_outcome_side: "no" }),
  );
  if (no.away !== "NAU" || no.home !== "SDAK" || no.outcome !== "NAU") {
    throw new Error(`expected NAU@SDAK complement outcome NAU, got ${JSON.stringify(no)}`);
  }
});

Deno.test("normalize: unparseable tickers and unknown sides raise, never guess", () => {
  const bad: Partial<WhaleTradeRow>[] = [
    { market_ticker: "MKT-AAA" }, // unknown series / no YES-code suffix
    { market_ticker: "KXNBAGAME-26NOV24BOSMIA" }, // no YES-code suffix
    { market_ticker: "KXNFLGAME-26NOV30CARTB-ATL" }, // YES code not in the matchup
    { market_ticker: "KXNBAGAME-26NOV24XXXXXX-BOS" }, // team segment does not parse
    { taker_outcome_side: "both" }, // unknown side
  ];
  for (const overrides of bad) {
    let threw = false;
    try {
      normalizeWhaleTrade(row(overrides));
    } catch {
      threw = true;
    }
    if (!threw) {
      throw new Error(`expected normalizeWhaleTrade to raise for ${JSON.stringify(overrides)}`);
    }
  }
});

Deno.test("unsupported methods return 405 with the Allow header", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/whale-trades", { method }),
    );
    if (res.status !== 405) {
      throw new Error(`expected 405 for ${method}, got ${res.status}`);
    }
    if (res.headers.get("Allow") !== "GET, OPTIONS") {
      throw new Error(`expected Allow: GET, OPTIONS, got ${res.headers.get("Allow")}`);
    }
  }
});

Deno.test("preflight from the app origin gets 204 plus ACAO, methods and headers", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/whale-trades", {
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
      new Request("https://example.supabase.co/functions/v1/whale-trades", {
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

Deno.test("preflight with WHALE_TRADES_ALLOWED_ORIGINS unset fails closed (no ACAO)", async () => {
  await withOrigins(undefined, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/whale-trades", {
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
      new Request("https://example.supabase.co/functions/v1/whale-trades"),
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

const GZIP_URL = "https://example.supabase.co/functions/v1/whale-trades";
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
  await res.body!.cancel(); // drain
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
