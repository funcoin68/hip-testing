import { createRateLimiter } from "../_shared/rate-limit.ts";

const handler = () => {
  return new Response(JSON.stringify({ status: "ok" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

// 4 req/s per client IP (HIP-59), in-memory, per-endpoint.
Deno.serve(createRateLimiter()(handler));
