// Behavioral tests for the shared per-IP rate limiter (HIP-59).
// Run with: deno test supabase/functions/_shared/
// The injected `now` clock makes the window-reset test deterministic — no
// real sleeps.

import { createRateLimiter } from "./rate-limit.ts";

const URL = "https://example.supabase.co/functions/v1/me";

function okHandler(): (req: Request) => Response {
  return () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

function get(ip?: string): Request {
  return new Request(URL, {
    headers: ip ? { "x-forwarded-for": ip } : {},
  });
}

Deno.test("requests at or under the limit pass through to the handler", async () => {
  const rateLimit = createRateLimiter();
  const wrapped = rateLimit(okHandler());
  for (let i = 0; i < 4; i++) {
    const res = await wrapped(get("203.0.113.1"));
    if (res.status !== 200) {
      throw new Error(`request ${i + 1} under the limit got ${res.status}, expected 200`);
    }
  }
});

Deno.test("5th request in the same window gets 429 with Retry-After and a JSON error body", async () => {
  const rateLimit = createRateLimiter();
  const wrapped = rateLimit(okHandler());
  for (let i = 0; i < 4; i++) {
    await wrapped(get("203.0.113.2"));
  }
  const res = await wrapped(get("203.0.113.2"));
  if (res.status !== 429) {
    throw new Error(`expected 429 on the 5th request, got ${res.status}`);
  }
  const retryAfter = res.headers.get("Retry-After");
  if (retryAfter === null || Number(retryAfter) < 1) {
    throw new Error(`expected a positive Retry-After header, got "${retryAfter}"`);
  }
  const contentType = res.headers.get("Content-Type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error(`expected a JSON Content-Type, got "${contentType}"`);
  }
  const body = await res.json();
  if (body.error !== "rate limit exceeded") {
    throw new Error(`expected a JSON error body, got ${JSON.stringify(body)}`);
  }
});

Deno.test("the window resets after 1 second", async () => {
  let t = 1_000_000;
  const rateLimit = createRateLimiter({ now: () => t });
  const wrapped = rateLimit(okHandler());
  for (let i = 0; i < 4; i++) {
    await wrapped(get("203.0.113.3"));
  }
  const blocked = await wrapped(get("203.0.113.3"));
  if (blocked.status !== 429) {
    throw new Error(`expected 429 before the reset, got ${blocked.status}`);
  }
  t += 1000; // advance the injected clock past the window
  const res = await wrapped(get("203.0.113.3"));
  if (res.status !== 200) {
    throw new Error(`expected 200 after the window reset, got ${res.status}`);
  }
});

Deno.test("OPTIONS preflights are never counted and never 429", async () => {
  const rateLimit = createRateLimiter();
  const wrapped = rateLimit(okHandler());
  const preflight = () =>
    new Request(URL, {
      method: "OPTIONS",
      headers: { "x-forwarded-for": "203.0.113.4" },
    });
  for (let i = 0; i < 10; i++) {
    const res = await wrapped(preflight());
    if (res.status !== 200) {
      throw new Error(`OPTIONS ${i + 1} got ${res.status}, expected pass-through`);
    }
  }
  // The 10 preflights must not have consumed the GET budget.
  for (let i = 0; i < 4; i++) {
    const res = await wrapped(get("203.0.113.4"));
    if (res.status !== 200) {
      throw new Error(`GET ${i + 1} after preflights got ${res.status}, expected 200`);
    }
  }
});

Deno.test("separate createRateLimiter() instances have independent budgets (per-endpoint keying)", async () => {
  const limitA = createRateLimiter();
  const limitB = createRateLimiter();
  const wrappedA = limitA(okHandler());
  const wrappedB = limitB(okHandler());
  const ip = "203.0.113.5";
  // Exhaust endpoint A's budget for this IP.
  for (let i = 0; i < 5; i++) {
    await wrappedA(get(ip));
  }
  const blockedA = await wrappedA(get(ip));
  if (blockedA.status !== 429) {
    throw new Error(`expected endpoint A exhausted (429), got ${blockedA.status}`);
  }
  // Endpoint B must be unaffected for the same IP.
  for (let i = 0; i < 4; i++) {
    const res = await wrappedB(get(ip));
    if (res.status !== 200) {
      throw new Error(
        `endpoint B request ${i + 1} got ${res.status} — budgets are not independent`,
      );
    }
  }
});

Deno.test("a missing x-forwarded-for falls into a shared limited bucket (no bypass)", async () => {
  const rateLimit = createRateLimiter();
  const wrapped = rateLimit(okHandler());
  for (let i = 0; i < 4; i++) {
    await wrapped(get());
  }
  const res = await wrapped(get());
  if (res.status !== 429) {
    throw new Error(`expected headerless requests to be limited, got ${res.status}`);
  }
});

Deno.test("rotating spoofed leftmost x-forwarded-for entries cannot bypass the limit", async () => {
  const rateLimit = createRateLimiter();
  const wrapped = rateLimit(okHandler());
  // The gateway-appended client IP is the RIGHTMOST entry; a client can
  // prepend arbitrary values, and those must not land in fresh buckets.
  for (let i = 0; i < 4; i++) {
    const res = await wrapped(get(`10.0.0.${i}, 203.0.113.7`));
    if (res.status !== 200) {
      throw new Error(`request ${i + 1} under the limit got ${res.status}, expected 200`);
    }
  }
  const res = await wrapped(get("10.0.0.99, 203.0.113.7"));
  if (res.status !== 429) {
    throw new Error(
      `expected 429 on the 5th request despite a fresh spoofed leftmost entry, got ${res.status}`,
    );
  }
});

Deno.test("429 responses carry the endpoint's CORS headers when provided", async () => {
  const rateLimit = createRateLimiter();
  const wrapped = rateLimit(okHandler(), {
    corsHeaders: () => ({ "Access-Control-Allow-Origin": "https://app.example" }),
  });
  for (let i = 0; i < 5; i++) {
    await wrapped(get("203.0.113.6"));
  }
  const res = await wrapped(get("203.0.113.6"));
  if (res.status !== 429) {
    throw new Error(`expected 429, got ${res.status}`);
  }
  if (res.headers.get("Access-Control-Allow-Origin") !== "https://app.example") {
    throw new Error(
      `expected ACAO on the 429, got ${res.headers.get("Access-Control-Allow-Origin")}`,
    );
  }
});
