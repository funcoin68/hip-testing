// Behavioral tests for the shared gzip helper (HIP-99): Accept-Encoding
// parsing (token match, wildcard, q=0 refusal), the 1KB threshold measured in
// BYTES (TextEncoder length, not string length), the Vary merge with a
// pre-existing Vary: Origin, and gunzip byte-identity of the compressed body
// against the uncompressed response for the same input.
// Run with: deno test supabase/functions/_shared/

import { acceptsGzip, GZIP_MIN_BYTES, jsonBodyResponse } from "./compress.ts";

const URL_ = "https://example.supabase.co/functions/v1/kalshi-events";
const JSON_HEADERS = { "Content-Type": "application/json" };

function req(acceptEncoding?: string): Request {
  return new Request(URL_, {
    headers: acceptEncoding ? { "Accept-Encoding": acceptEncoding } : {},
  });
}

// A JSON body of exactly n bytes once UTF-8 encoded: the wrapper
// `{"d":"..."}` costs 8 bytes, the padding is ASCII.
function bodyOfBytes(n: number): string {
  const body = `{"d":"${"x".repeat(n - 8)}"}`;
  if (new TextEncoder().encode(body).byteLength !== n) {
    throw new Error(`test bug: bodyOfBytes(${n}) produced a different length`);
  }
  return body;
}

async function gunzipText(res: Response): Promise<string> {
  const stream = res.body!.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

/* ================= acceptsGzip: header parsing ================= */

Deno.test("acceptsGzip: token match, wildcard, q=0 refusal, absent header", () => {
  const cases: [string | undefined, boolean][] = [
    ["gzip", true],
    ["br, gzip", true],
    ["gzip, deflate, br", true],
    ["*", true], // wildcard covers gzip
    ["gzip;q=0.8", true], // nonzero q is still acceptance
    ["gzip;q=0", false], // q=0 is an explicit refusal
    ["gzip;q=0.0", false],
    ["*;q=0", false],
    ["gzip;q=0, *", false], // explicit refusal wins over the wildcard (RFC 9110 §12.5.3)
    ["*, gzip;q=0", false], // wildcard does not override an explicit refusal
    ["*;q=0, gzip", true], // explicit acceptance wins over a wildcard refusal
    ["br", false], // br only: no gzip token
    ["identity", false],
    [undefined, false],
  ];
  for (const [acceptEncoding, expected] of cases) {
    const got = acceptsGzip(req(acceptEncoding));
    if (got !== expected) {
      throw new Error(
        `acceptsGzip(${JSON.stringify(acceptEncoding)}): expected ${expected}, got ${got}`,
      );
    }
  }
});

/* ================= the 1KB threshold ================= */

Deno.test("a 1023-byte body stays plain even with Accept-Encoding: gzip", async () => {
  const body = bodyOfBytes(GZIP_MIN_BYTES - 1);
  const res = await jsonBodyResponse(body, 200, req("gzip"), JSON_HEADERS);
  if (res.headers.has("Content-Encoding")) {
    throw new Error(`expected no Content-Encoding under 1KB, got ${res.headers.get("Content-Encoding")}`);
  }
  // Headers pass through untouched under the threshold — no Vary is added.
  if (res.headers.has("Vary")) {
    throw new Error(`expected no Vary under 1KB, got ${res.headers.get("Vary")}`);
  }
  if (await res.text() !== body) {
    throw new Error("expected the plain body under 1KB");
  }
});

Deno.test("a 1024-byte body is gzipped when the client accepts gzip", async () => {
  const body = bodyOfBytes(GZIP_MIN_BYTES);
  const res = await jsonBodyResponse(body, 200, req("gzip"), JSON_HEADERS);
  if (res.headers.get("Content-Encoding") !== "gzip") {
    throw new Error(`expected Content-Encoding: gzip, got ${res.headers.get("Content-Encoding")}`);
  }
  if (!(res.headers.get("Vary") ?? "").includes("Accept-Encoding")) {
    throw new Error(`expected Vary to include Accept-Encoding, got ${res.headers.get("Vary")}`);
  }
  if (res.headers.get("Content-Type") !== "application/json") {
    throw new Error(`expected Content-Type preserved, got ${res.headers.get("Content-Type")}`);
  }
  if (await gunzipText(res) !== body) {
    throw new Error("expected gunzip to reproduce the original body");
  }
});

Deno.test("the threshold counts bytes, not characters (multi-byte UTF-8)", async () => {
  // 408 characters but ~1.2KB once encoded: compressible.
  const body = JSON.stringify({ d: "€".repeat(400) });
  const res = await jsonBodyResponse(body, 200, req("gzip"), JSON_HEADERS);
  if (res.headers.get("Content-Encoding") !== "gzip") {
    throw new Error(`expected gzip for a >=1KB byte body, got ${res.headers.get("Content-Encoding")}`);
  }
  if (await gunzipText(res) !== body) {
    throw new Error("expected gunzip to reproduce the multi-byte body");
  }
});

/* ================= Vary and pass-through ================= */

Deno.test("a >=1KB body without Accept-Encoding is served plain with Vary: Accept-Encoding", async () => {
  const body = bodyOfBytes(2048);
  const res = await jsonBodyResponse(body, 200, req(), JSON_HEADERS);
  if (res.headers.has("Content-Encoding")) {
    throw new Error(`expected no Content-Encoding without AE, got ${res.headers.get("Content-Encoding")}`);
  }
  if (res.headers.get("Vary") !== "Accept-Encoding") {
    throw new Error(`expected Vary: Accept-Encoding, got ${res.headers.get("Vary")}`);
  }
  if (await res.text() !== body) {
    throw new Error("expected the plain body without AE");
  }
});

Deno.test("an existing Vary: Origin is extended, never replaced, and other headers pass through", async () => {
  const headers = {
    ...JSON_HEADERS,
    "Vary": "Origin",
    "Access-Control-Allow-Origin": "https://app.example",
    "Cache-Control": "max-age=300",
  };
  const res = await jsonBodyResponse(bodyOfBytes(2048), 200, req("gzip"), headers);
  if (res.headers.get("Vary") !== "Origin, Accept-Encoding") {
    throw new Error(`expected Vary: Origin, Accept-Encoding, got ${res.headers.get("Vary")}`);
  }
  if (res.headers.get("Access-Control-Allow-Origin") !== "https://app.example") {
    throw new Error(`expected ACAO preserved, got ${res.headers.get("Access-Control-Allow-Origin")}`);
  }
  if (res.headers.get("Cache-Control") !== "max-age=300") {
    throw new Error(`expected Cache-Control preserved, got ${res.headers.get("Cache-Control")}`);
  }
  if (res.status !== 200) {
    throw new Error(`expected status 200, got ${res.status}`);
  }
  await res.body!.cancel(); // drain
});

Deno.test("a non-200 status is preserved on the compressed response", async () => {
  const res = await jsonBodyResponse(bodyOfBytes(2048), 500, req("gzip"), JSON_HEADERS);
  if (res.status !== 500) {
    throw new Error(`expected status 500, got ${res.status}`);
  }
  if (res.headers.get("Content-Encoding") !== "gzip") {
    throw new Error(`expected gzip on a large 500 body, got ${res.headers.get("Content-Encoding")}`);
  }
  await res.body!.cancel(); // drain
});

/* ================= byte-identity ================= */

Deno.test("gunzipped bytes are identical to the uncompressed response body", async () => {
  const body = bodyOfBytes(4096);
  const gz = await jsonBodyResponse(body, 200, req("gzip"), JSON_HEADERS);
  const plain = await jsonBodyResponse(body, 200, req(), JSON_HEADERS);
  const stream = gz.body!.pipeThrough(new DecompressionStream("gzip"));
  const [gunzipped, plainBytes] = await Promise.all([
    new Response(stream).arrayBuffer(),
    plain.arrayBuffer(),
  ]);
  const a = new Uint8Array(gunzipped);
  const b = new Uint8Array(plainBytes);
  if (a.length !== b.length || a.some((byte, i) => byte !== b[i])) {
    throw new Error("expected gunzipped bytes to equal the uncompressed body bytes");
  }
});
