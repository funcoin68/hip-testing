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
  limit?: number; // max non-OPTIONS requests per window (default 4)
  windowMs?: number; // window length in ms (default 1000)
  now?: () => number; // injectable clock for deterministic tests
}

type Handler = (req: Request) => Promise<Response> | Response;

interface Bucket {
  windowStart: number;
  count: number;
}

// Above this many distinct IPs, each check evicts expired buckets so the map
// cannot grow without bound under many distinct client IPs.
const MAX_BUCKETS = 1000;

export function createRateLimiter(options: RateLimiterOptions = {}) {
  const limit = options.limit ?? 4;
  const windowMs = options.windowMs ?? 1000;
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

      // Supabase's edge runtime sets x-forwarded-for; the first entry is the
      // client. A missing header falls into a shared "unknown" bucket — fail
      // toward limiting, not toward bypass.
      const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() ||
        "unknown";
      const t = now();

      let bucket = buckets.get(ip);
      if (!bucket || t - bucket.windowStart >= windowMs) {
        bucket = { windowStart: t, count: 0 };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;

      if (bucket.count > limit) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((bucket.windowStart + windowMs - t) / 1000),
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

      if (buckets.size > MAX_BUCKETS) {
        for (const [key, b] of buckets) {
          if (t - b.windowStart >= windowMs) buckets.delete(key);
        }
      }

      return await handler(req);
    };
  };
}
