// /me — persist the signed-in user (upsert on users.id) and their login
// session (upsert on user_sessions.(user_id, session_id)), then return the
// profile plus session stats.
//
// Auth (HIP-51): the web app runs its own Google OAuth flow (no Supabase
// Auth — portability requirement), so this function verifies the app-minted
// access token itself (see token.ts): base64url(payload).base64url(
// HMAC-SHA256(payload, SESSION_SECRET)) with payload =
// { sub, email, name, avatarUrl, sid, exp, typ }. `sub` (Google subject id)
// is the users.id key; `sid` is minted once per completed sign-in, so reloads
// reuse it and bump last_seen_at instead of inserting; `typ` must be
// "web-access" so a leaked httpOnly cookie token (typ "session") cannot be
// replayed here. The gateway's verify_jwt = true (supabase/config.toml) only
// checks the anon key in Authorization; the HMAC check below is the real
// gate and runs before any DB client is created — bad tokens get 401 and
// write nothing.
//
// CORS: the browser calls this cross-origin from the app domain, so responses
// carry an Access-Control-Allow-Origin header. ME_ALLOWED_ORIGINS
// (comma-separated) lists the origins allowed to call this function. When it
// is unset the function FAILS CLOSED — no Access-Control-Allow-Origin header
// is emitted, so browsers block every cross-origin call (bearer-header auth
// makes the endpoint non-CSRF-able, but a wildcard would let any origin
// replay a captured x-user-token). The startup warn below makes a missing
// allowlist visible in the function logs.
//
// Serving: Deno.serve is top-level and unconditional — the Supabase Edge
// Runtime loads this module via its worker bootstrap, where import.meta.main
// is not guaranteed to be true, so gating on it could leave the function
// never serving. The request handler lives in handler.ts so tests can import
// it without starting a server.

import { corsHeaders, handler } from "./handler.ts";
import { createRateLimiter } from "../_shared/rate-limit.ts";

if (!Deno.env.get("ME_ALLOWED_ORIGINS")) {
  console.warn(
    "ME_ALLOWED_ORIGINS unset — /me emits no Access-Control-Allow-Origin, so " +
      "browsers block every cross-origin call; set it to the app origin(s)",
  );
}

// 4 req/s per client IP (HIP-59), in-memory, per-endpoint (this factory call
// gives /me its own bucket map). 429s carry the same fail-closed ACAO logic
// as normal responses.
Deno.serve(createRateLimiter()(handler, { corsHeaders }));
