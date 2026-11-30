// Behavioral tests for the /league-counts edge function: fail-closed CORS
// keyed on ME_ALLOWED_ORIGINS, method handling, and the pure buildLiveFilter
// seam (the PostgREST or-string for the live count). Imports the handler from
// handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/league-counts/
// (--allow-env: the tests set/unset ME_ALLOWED_ORIGINS per case.)

import { buildLiveFilter, handler } from "./handler.ts";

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
