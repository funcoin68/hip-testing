// Per-IP, per-endpoint rate limiter for Supabase edge functions (HIP-59).
//
// Each edge function calls createRateLimiter() once at module scope, so every
// function gets its OWN bucket map — exhausting the budget on /me can never
// 429 the same IP on /whale-trades. State is in-memory only (no migration, no
// table): a fixed 1-second window per client IP, 4 non-OPTIONS requests per
// window. Note this is per-isolate: Supabase may run a function in several
// isolates, so 4/s is enforced per isolate, not globally — inherent to the
// in-memory requirement.
//
// The wrapped handler is untouched; the limiter lives at the Deno.serve layer
// in each function's index.ts, so existing handler tests keep passing.

export interface RateLimiterOptions {
  now?: () => number; // injectable clock for deterministic tests
}

type Handler = (req: Request) => Promise<Response> | Response;

interface Bucket {
  windowStart: number;
  count: number;
}

// The ticket's limit: 4 non-OPTIONS requests per 1-second window per IP.
const LIMIT = 4;
const WINDOW_MS = 1000;

// Above this many distinct IPs, each request first sweeps expired buckets and
// then hard-caps the map by evicting the oldest entries, so the map cannot
// grow without bound under a flood of distinct client IPs. Caveat: eviction
// can drop an ACTIVE client's bucket, resetting its count — under a
// >=MAX_BUCKETS distinct-IP flood the limit weakens; it is not abuse-proof.
const MAX_BUCKETS = 1000;

export function createRateLimiter(options: RateLimiterOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const buckets = new Map<string, Bucket>();

  return function rateLimit(
    handler: Handler,
    extra?: { corsHeaders?: (req: Request) => Record<string, string> },
  ): Handler {
    return async (req: Request): Promise<Response> => {
      // CORS preflights are never counted and never 429 — the browser needs
      // them to succeed or the real request never happens.
      if (req.method === "OPTIONS") {
        return await handler(req);
      }

      // Supabase's edge gateway appends the real client IP to
      // x-forwarded-for, so the LAST entry is the platform-attested one. The
      // leftmost entry is client-supplied — keying on it would let an
      // attacker rotate spoofed values and bypass the limit entirely. If the
      // gateway overwrites the header instead, first and last are identical,
      // so rightmost is safe under both semantics. A missing header falls
      // into a shared "unknown" bucket — fail toward limiting, not bypass.
      const ip = (req.headers.get("x-forwarded-for") ?? "").split(",").pop()
        ?.trim() || "unknown";
      const t = now();

      // Bound memory before touching buckets: sweep expired entries, then
      // hard-cap by evicting the oldest (Map preserves insertion order) so
      // the map stays <= MAX_BUCKETS even inside a single window. Runs on
      // every request, including ones about to be 429'd.
      if (buckets.size >= MAX_BUCKETS) {
        for (const [key, b] of buckets) {
          if (t - b.windowStart >= WINDOW_MS) buckets.delete(key);
        }
        while (buckets.size >= MAX_BUCKETS) {
          const oldest = buckets.keys().next().value;
          if (oldest === undefined) break;
          buckets.delete(oldest);
        }
      }

      let bucket = buckets.get(ip);
      if (!bucket || t - bucket.windowStart >= WINDOW_MS) {
        bucket = { windowStart: t, count: 0 };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;

      if (bucket.count > LIMIT) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((bucket.windowStart + WINDOW_MS - t) / 1000),
        );
        // 429s on browser-facing endpoints carry the same fail-closed ACAO
        // logic as normal responses, so the web app sees a readable 429
        // instead of a bare network error.
        return new Response(JSON.stringify({ error: "rate limit exceeded" }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": String(retryAfterSeconds),
            ...(extra?.corsHeaders?.(req) ?? {}),
          },
        });
      }

      return await handler(req);
    };
  };
}
