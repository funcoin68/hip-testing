// Behavioral tests for the CORS policy of the /me edge function. Imports the
// handler from handler.ts (not index.ts) so no server is started.
// Run with: deno test --allow-env supabase/functions/me/
// (--allow-env: the tests set/unset ME_ALLOWED_ORIGINS per case.)

import { handler, json } from "./handler.ts";

const ORIGIN = "https://www.oddsbuddy.us";

function preflight(origin: string): Request {
  return new Request("https://example.supabase.co/functions/v1/me", {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization,x-user-token",
    },
  });
}

Deno.test("preflight from the app origin gets ACAO plus methods and headers", async () => {
  const previous = Deno.env.get("ME_ALLOWED_ORIGINS");
  Deno.env.set("ME_ALLOWED_ORIGINS", ORIGIN);
  try {
    const res = await handler(preflight(ORIGIN));
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`expected 2xx preflight, got ${res.status}`);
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
    for (const h of ["authorization", "x-user-token"]) {
      if (!allowHeaders.toLowerCase().includes(h)) {
        throw new Error(`expected Allow-Headers to include ${h}, got "${allowHeaders}"`);
      }
    }
  } finally {
    if (previous === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
    else Deno.env.set("ME_ALLOWED_ORIGINS", previous);
  }
});

Deno.test("preflight from a non-allowlisted origin gets no ACAO header", async () => {
  const previous = Deno.env.get("ME_ALLOWED_ORIGINS");
  Deno.env.set("ME_ALLOWED_ORIGINS", ORIGIN);
  try {
    const res = await handler(preflight("https://evil.example"));
    if (res.headers.has("Access-Control-Allow-Origin")) {
      throw new Error(
        `expected no ACAO for evil.example, got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
    }
  } finally {
    if (previous === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
    else Deno.env.set("ME_ALLOWED_ORIGINS", previous);
  }
});

Deno.test("preflight with ME_ALLOWED_ORIGINS unset fails closed (no ACAO)", async () => {
  const previous = Deno.env.get("ME_ALLOWED_ORIGINS");
  Deno.env.delete("ME_ALLOWED_ORIGINS");
  try {
    const res = await handler(preflight(ORIGIN));
    if (res.headers.has("Access-Control-Allow-Origin")) {
      throw new Error(
        `expected fail-closed (no ACAO), got ${res.headers.get("Access-Control-Allow-Origin")}`,
      );
    }
  } finally {
    if (previous === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
    else Deno.env.set("ME_ALLOWED_ORIGINS", previous);
  }
});

Deno.test("GET with SESSION_SECRET unset returns 500 and logs the missing var name", async () => {
  const envKeys = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SESSION_SECRET"];
  const previous = envKeys.map((k) => [k, Deno.env.get(k)] as const);
  Deno.env.set("SUPABASE_URL", "https://example.supabase.co");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
  Deno.env.delete("SESSION_SECRET");

  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/me", {
        headers: { "x-user-token": "some-token" },
      }),
    );
    if (res.status !== 500) {
      throw new Error(`expected 500, got ${res.status}`);
    }
    const body = await res.json();
    if (body.error !== "server misconfigured") {
      throw new Error(`expected "server misconfigured" body, got ${JSON.stringify(body)}`);
    }
    const line = logged.find((l) => l.includes("missing required env var"));
    if (!line || !line.includes("SESSION_SECRET")) {
      throw new Error(
        `expected a log line naming SESSION_SECRET, got ${JSON.stringify(logged)}`,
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

Deno.test("unsupported method returns 405 with Allow header", async () => {
  const res = await handler(
    new Request("https://example.supabase.co/functions/v1/me", {
      method: "POST",
      headers: { "x-user-token": "some-token" },
    }),
  );
  if (res.status !== 405) {
    throw new Error(`expected 405 for POST, got ${res.status}`);
  }
  if (res.headers.get("Allow") !== "GET, OPTIONS") {
    throw new Error(`expected Allow: GET, OPTIONS, got ${res.headers.get("Allow")}`);
  }
});

Deno.test("GET with no x-user-token returns 401", async () => {
  const res = await handler(
    new Request("https://example.supabase.co/functions/v1/me"),
  );
  if (res.status !== 401) {
    throw new Error(`expected 401 without a token, got ${res.status}`);
  }
});

/* ================= gzip (HIP-99) ================= */

const GZIP_URL = "https://example.supabase.co/functions/v1/me";
const BIG_PAYLOAD = { data: "x".repeat(2048) };

function withOrigins<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("ME_ALLOWED_ORIGINS");
  if (value === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
  else Deno.env.set("ME_ALLOWED_ORIGINS", value);
  return fn().finally(() => {
    if (previous === undefined) Deno.env.delete("ME_ALLOWED_ORIGINS");
    else Deno.env.set("ME_ALLOWED_ORIGINS", previous);
  });
}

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
