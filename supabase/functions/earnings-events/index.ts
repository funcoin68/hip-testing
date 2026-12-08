// /earnings-events — return league='EARNINGS' kalshi_events rows for the web
// app's Earnings tab (HIP-106), each event with its markets and each market's
// own whale trades/volume (no event-level aggregate, no ESPN/live state —
// the UI shows only the event date). See handler.ts for the shaping rules.
//
// Auth: the gateway's verify_jwt = true (supabase/config.toml) requires the
// project anon key as the Bearer token — the same key the browser already
// sends for every Supabase call. The data itself is anon-readable via RLS,
// so the function queries with the anon key; no service role is involved.
//
// CORS: the browser calls this cross-origin from the app domain, so
// responses carry an Access-Control-Allow-Origin header.
// EARNINGS_EVENTS_ALLOWED_ORIGINS (comma-separated) lists the origins allowed
// to call this function. When it is unset the function FAILS CLOSED — no
// Access-Control-Allow-Origin header is emitted, so browsers block every
// cross-origin call. The startup warn below makes a missing allowlist
// visible in the function logs.
//
// Serving: Deno.serve is top-level and unconditional — the Supabase Edge
// Runtime loads this module via its worker bootstrap, where import.meta.main
// is not guaranteed to be true, so gating on it could leave the function
// never serving. The request handler lives in handler.ts so tests can import
// it without starting a server.

import { corsHeaders, handler } from "./handler.ts";
import { createRateLimiter } from "../_shared/rate-limit.ts";

if (!Deno.env.get("EARNINGS_EVENTS_ALLOWED_ORIGINS")) {
  console.warn(
    "EARNINGS_EVENTS_ALLOWED_ORIGINS unset — /earnings-events emits no " +
      "Access-Control-Allow-Origin, so browsers block every cross-origin " +
      "call; set it to the app origin(s)",
  );
}

// 4 req/s per client IP (HIP-59), in-memory, per-endpoint (this factory call
// gives /earnings-events its own bucket map). 429s carry the same fail-closed
// ACAO logic as normal responses.
Deno.serve(createRateLimiter()(handler, { corsHeaders }));
