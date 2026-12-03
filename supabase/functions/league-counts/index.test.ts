// Behavioral tests for the /league-counts edge function: fail-closed CORS
// keyed on ME_ALLOWED_ORIGINS, method handling, the pure buildLiveFilter
// seam (the PostgREST or-string for the live count), and the HIP-76 5-minute
// response cache (via createLeagueCountsHandler with an injected fetchCounts
// stub and clock — no DB is touched). Imports the handler from handler.ts
// (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/league-counts/
// (--allow-env: the tests set/unset ME_ALLOWED_ORIGINS per case.)

import { gunzipText } from "../_shared/gzip-test-helpers.ts";
import { buildLiveFilter, createLeagueCountsHandler, handler } from "./handler.ts";

const URL_ = "https://example.supabase.co/functions/v1/league-counts";

const ORIGIN = "https://www.oddsbuddy.us";

function withOrigins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("ME_ALLOWED_ORIGINS");
  if (value === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
  else Deno.env.set("ME_ALLOWED_ORIGINS", value);
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
    else Deno.env.set("ME_ALLOWED_ORIGINS", previous);
  });
}

/* ================= buildLiveFilter (AC 3) ================= */

Deno.test("buildLiveFilter: live = ESPN live state present OR scheduled start in the past", () => {
  const filter = buildLiveFilter("2026-11-30T20:00:00.000Z");
  const expected =
    'espn_period.not.is.null,espn_start_ts.lt."2026-11-30T20:00:00.000Z"';
  if (filter !== expected) {
    throw new Error(`expected or-filter ${expected}, got ${filter}`);
  }
});

/* ================= method handling ================= */

Deno.test("unsupported methods return 405 with the Allow header", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/league-counts", { method }),
    );
    if (res.status !== 405) {
      throw new Error(`expected 405 for ${method}, got ${res.status}`);
    }
    if (res.headers.get("Allow") !== "GET, OPTIONS") {
      throw new Error(`expected Allow: GET, OPTIONS, got ${res.headers.get("Allow")}`);
    }
  }
});

/* ================= CORS (AC 4: ME_ALLOWED_ORIGINS, fail closed) ================= */

Deno.test("preflight from an allowlisted origin gets 204 plus ACAO echoing that origin", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/league-counts", {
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

Deno.test("preflight from an origin not in the list gets no ACAO header", async () => {
  await withOrigins(ORIGIN, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/league-counts", {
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

Deno.test("preflight with ME_ALLOWED_ORIGINS unset fails closed (no ACAO)", async () => {
  await withOrigins(undefined, async () => {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/league-counts", {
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

/* ================= misconfiguration ================= */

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
      new Request("https://example.supabase.co/functions/v1/league-counts"),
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

/* ================= response cache (HIP-76) ================= */

const COUNTS = {
  NBA: { active: 3, live: 1 },
  NFL: { active: 2, live: 0 },
  CFB: { active: 4, live: 2 },
};

// The cache flow runs after the env check, so cache tests need SUPABASE_URL /
// SUPABASE_ANON_KEY set — dummy values; fetchCounts is stubbed, no DB call.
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

Deno.test("HIP-88: the response carries a CFB entry alongside NBA/NFL and the CFB count rides the same cache", async () => {
  await withSupabaseEnv(async () => {
    let calls = 0;
    const h = createLeagueCountsHandler({
      now: () => 1_000_000, // frozen clock: always inside the TTL
      fetchCounts: () => {
        calls += 1;
        return Promise.resolve(COUNTS);
      },
    });
    const res1 = await h(new Request(URL_));
    const res2 = await h(new Request(URL_));
    if (calls !== 1) {
      throw new Error(`expected the DB fetch to run once within the TTL, ran ${calls} times`);
    }
    const text1 = await res1.text();
    const body = JSON.parse(text1);
    if (body.CFB?.active !== 4 || body.CFB?.live !== 2) {
      throw new Error(`expected a CFB entry {active:4, live:2}, got ${JSON.stringify(body.CFB)}`);
    }
    if (body.NBA?.active !== 3 || body.NFL?.active !== 2) {
      throw new Error(`expected NBA/NFL entries unchanged, got ${text1}`);
    }
    const body2 = JSON.parse(await res2.text());
    if (body2.CFB?.active !== 4) {
      throw new Error(`expected the cached response to carry the CFB entry, got ${JSON.stringify(body2)}`);
    }
  });
});

Deno.test("AC1+AC4: within the TTL a second request (any caller) is served from cache with no refetch and a byte-identical body", async () => {
  await withSupabaseEnv(async () => {
    let calls = 0;
    const h = createLeagueCountsHandler({
      now: () => 1_000_000, // frozen clock: always inside the TTL
      fetchCounts: () => {
        calls += 1;
        return Promise.resolve(COUNTS);
      },
    });
    const res1 = await h(
      new Request(URL_, {
        headers: { Origin: "https://a.example", "x-forwarded-for": "1.1.1.1" },
      }),
    );
    const res2 = await h(
      new Request(URL_, {
        headers: { Origin: "https://b.example", "x-forwarded-for": "2.2.2.2" },
      }),
    );
    if (calls !== 1) {
      throw new Error(`expected the DB fetch to run once within the TTL, ran ${calls} times`);
    }
    if (res1.status !== 200 || res2.status !== 200) {
      throw new Error(`expected 200/200, got ${res1.status}/${res2.status}`);
    }
    const body1 = await res1.text();
    const body2 = await res2.text();
    if (body1 !== body2) {
      throw new Error(`expected byte-identical cached bodies, got ${body1} vs ${body2}`);
    }
    if (body1 !== JSON.stringify(COUNTS)) {
      throw new Error(`expected the unchanged counts body shape, got ${body1}`);
    }
  });
});

Deno.test("AC2: after the TTL expires the next request refetches, and later requests serve the new cache entry", async () => {
  await withSupabaseEnv(async () => {
    let calls = 0;
    let t = 0;
    const h = createLeagueCountsHandler({
      now: () => t,
      fetchCounts: () => {
        calls += 1;
        // Distinct payload per fetch so "fresh" vs "stale" is observable.
        return Promise.resolve({
          NBA: { active: calls, live: 0 },
          NFL: { active: 0, live: 0 },
          CFB: { active: 0, live: 0 },
        });
      },
    });
    const res1 = await h(new Request(URL_));
    t += 300_000 + 1; // just past the 5-minute TTL
    const res2 = await h(new Request(URL_));
    const res3 = await h(new Request(URL_));
    if (calls !== 2) {
      throw new Error(`expected a refetch after TTL expiry (2 fetches total), got ${calls}`);
    }
    const body2 = await res2.text();
    const body3 = await res3.text();
    if (!body2.includes('"active":2')) {
      throw new Error(`expected the post-expiry response to carry fresh counts, got ${body2}`);
    }
    if (body3 !== body2) {
      throw new Error(`expected the third request served from the new cache entry, got ${body3}`);
    }
    if (res1.status !== 200 || res2.status !== 200 || res3.status !== 200) {
      throw new Error(
        `expected all 200, got ${res1.status}/${res2.status}/${res3.status}`,
      );
    }
  });
});

Deno.test("a failed fetch returns 500, logs the failure, and is never cached", async () => {
  await withSupabaseEnv(async () => {
    let calls = 0;
    const h = createLeagueCountsHandler({
      fetchCounts: () => {
        calls += 1;
        return Promise.reject(new Error("db down"));
      },
    });
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const res1 = await h(new Request(URL_));
      const res2 = await h(new Request(URL_));
      if (res1.status !== 500 || res2.status !== 500) {
        throw new Error(`expected 500/500, got ${res1.status}/${res2.status}`);
      }
      const body = await res1.json();
      if (body.error !== "failed to load league counts") {
        throw new Error(`expected the unchanged 500 body, got ${JSON.stringify(body)}`);
      }
      if (calls !== 2) {
        throw new Error(`expected every request to retry the DB (errors not cached), got ${calls}`);
      }
      if (!logged.some((l) => l.includes("kalshi_events count query failed"))) {
        throw new Error(`expected a failure log line, got ${JSON.stringify(logged)}`);
      }
    } finally {
      console.error = originalError;
    }
  });
});

Deno.test("AC3: Cache-Control: max-age=300 is set on 200, 500, 405, and 204 responses", async () => {
  // 405 and 204 need no env or DB.
  const res405 = await handler(new Request(URL_, { method: "POST" }));
  const res204 = await handler(new Request(URL_, { method: "OPTIONS" }));

  // 500 (misconfigured): SUPABASE env unset.
  const envKeys = ["SUPABASE_URL", "SUPABASE_ANON_KEY"] as const;
  const previous = envKeys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.delete("SUPABASE_URL");
  Deno.env.delete("SUPABASE_ANON_KEY");
  const originalError = console.error;
  console.error = () => {}; // silence the expected misconfig log
  let res500: Response;
  try {
    res500 = await handler(new Request(URL_));
  } finally {
    console.error = originalError;
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }

  // 200 via a stubbed handler.
  const res200 = await withSupabaseEnv(() =>
    createLeagueCountsHandler({ fetchCounts: () => Promise.resolve(COUNTS) })(
      new Request(URL_),
    )
  );

  for (const [label, res] of [
    ["200", res200],
    ["500", res500],
    ["405", res405],
    ["204", res204],
  ] as const) {
    const cc = res.headers.get("Cache-Control");
    if (cc !== "max-age=300") {
      throw new Error(`expected Cache-Control: max-age=300 on ${label}, got ${cc}`);
    }
  }
});

/* ================= gzip (HIP-99) ================= */

Deno.test("HIP-99: the sub-1KB counts body is never gzipped, and Cache-Control stays max-age=300", async () => {
  await withSupabaseEnv(async () => {
    const h = createLeagueCountsHandler({ fetchCounts: () => Promise.resolve(COUNTS) });
    const res = await h(new Request(URL_, { headers: { "Accept-Encoding": "gzip" } }));
    if (res.headers.has("Content-Encoding")) {
      throw new Error(
        `expected no Content-Encoding for a <1KB body, got ${res.headers.get("Content-Encoding")}`,
      );
    }
    if (res.headers.get("Cache-Control") !== "max-age=300") {
      throw new Error(`expected Cache-Control: max-age=300, got ${res.headers.get("Cache-Control")}`);
    }
    const body = JSON.parse(await res.text());
    if (body.NBA?.active !== 3 || body.CFB?.live !== 2) {
      throw new Error(`expected the plain counts body, got ${JSON.stringify(body)}`);
    }
  });
});

Deno.test("HIP-99: one cache entry serves both Accept-Encoding variants byte-identically", async () => {
  await withSupabaseEnv(async () => {
    let calls = 0;
    const h = createLeagueCountsHandler({
      fetchCounts: () => {
        calls += 1;
        return Promise.resolve(COUNTS);
      },
    });
    // First request (with AE) populates the cache; the next two are hits,
    // one without AE and one with it.
    const fresh = await h(new Request(URL_, { headers: { "Accept-Encoding": "gzip" } }));
    const cachedPlain = await h(new Request(URL_));
    const cachedGzip = await h(new Request(URL_, { headers: { "Accept-Encoding": "gzip" } }));
    if (calls !== 1) {
      throw new Error(`expected the DB fetch to run once, ran ${calls} times`);
    }
    const [t1, t2, t3] = await Promise.all([fresh.text(), cachedPlain.text(), cachedGzip.text()]);
    if (t1 !== t2 || t2 !== t3) {
      throw new Error("expected identical bodies across cache and AE variants");
    }
    for (const res of [fresh, cachedPlain, cachedGzip]) {
      if (res.headers.has("Content-Encoding")) {
        throw new Error("expected no Content-Encoding on the sub-1KB counts body");
      }
      if (res.headers.get("Cache-Control") !== "max-age=300") {
        throw new Error(`expected Cache-Control: max-age=300, got ${res.headers.get("Cache-Control")}`);
      }
    }
  });
});

// An inflated counts payload (>=1KB serialized) to exercise the compressed
// path — the real three-league body is ~100 bytes. Extra league keys ride the
// same Record shape; JSON.parse keeps the stub untyped (the handler treats
// the payload as opaque JSON).
const BIG_COUNTS_JSON = JSON.stringify(
  Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => [`L${i}`, { active: 100 + i, live: i % 3 }]),
  ),
);

Deno.test("HIP-99: a >=1KB cached body is gzipped for Accept-Encoding: gzip and served plain otherwise, byte-identical after gunzip", async () => {
  await withSupabaseEnv(async () => {
    let calls = 0;
    const h = createLeagueCountsHandler({
      now: () => 1_000_000, // frozen clock: both requests hit the one cache entry
      fetchCounts: () => {
        calls += 1;
        return Promise.resolve(JSON.parse(BIG_COUNTS_JSON));
      },
    });
    // Fresh fetch (with AE) populates the cache compressed; the cache hit
    // without AE must come back plain from the same uncompressed entry.
    const gz = await h(new Request(URL_, { headers: { "Accept-Encoding": "gzip" } }));
    if (gz.headers.get("Content-Encoding") !== "gzip") {
      throw new Error(`expected Content-Encoding: gzip, got ${gz.headers.get("Content-Encoding")}`);
    }
    if (!(gz.headers.get("Vary") ?? "").includes("Accept-Encoding")) {
      throw new Error(`expected Vary to include Accept-Encoding, got ${gz.headers.get("Vary")}`);
    }
    if (gz.headers.get("Cache-Control") !== "max-age=300") {
      throw new Error(`expected Cache-Control: max-age=300, got ${gz.headers.get("Cache-Control")}`);
    }
    const plain = await h(new Request(URL_));
    if (plain.headers.has("Content-Encoding")) {
      throw new Error("expected no Content-Encoding without Accept-Encoding");
    }
    if (calls !== 1) {
      throw new Error(`expected the DB fetch to run once, ran ${calls} times`);
    }
    const [gunzipped, plainText] = await Promise.all([gunzipText(gz), plain.text()]);
    if (gunzipped !== plainText || plainText !== BIG_COUNTS_JSON) {
      throw new Error("expected gunzipped and plain bodies to equal the cached counts JSON");
    }
  });
});
