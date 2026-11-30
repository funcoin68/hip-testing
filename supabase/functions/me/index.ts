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

import { createClient } from "jsr:@supabase/supabase-js@2";
import { verifyUserToken } from "./token.ts";

if (!Deno.env.get("ME_ALLOWED_ORIGINS")) {
  console.warn(
    "ME_ALLOWED_ORIGINS unset — /me emits no Access-Control-Allow-Origin, so " +
      "browsers block every cross-origin call; set it to the app origin(s)",
  );
}

function corsHeaders(req: Request): Record<string, string> {
  const allowed = (Deno.env.get("ME_ALLOWED_ORIGINS") ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const origin = req.headers.get("origin") ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-user-token, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
  // Fail closed: only an explicitly allowlisted origin gets an ACAO header;
  // an empty allowlist means no cross-origin browser access at all.
  if (allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

function json(body: unknown, status: number, req: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(req) },
  });
}

// Exported so index.test.ts can exercise the CORS policy without starting a
// server; production serving happens via the import.meta.main guard below.
export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }

  const token = req.headers.get("x-user-token");
  if (!token) {
    return json({ error: "missing x-user-token" }, 401, req);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const sessionSecret = Deno.env.get("SESSION_SECRET");
  if (!supabaseUrl || !serviceRoleKey || !sessionSecret) {
    return json({ error: "server misconfigured" }, 500, req);
  }

  // The real auth gate: verify signature, expiry, token type, and claim shape
  // BEFORE any DB client exists, so invalid tokens can never write.
  const claims = await verifyUserToken(token, sessionSecret);
  if (!claims) {
    return json({ error: "invalid or expired token" }, 401, req);
  }

  const service = createClient(supabaseUrl, serviceRoleKey);

  // First call inserts one row; later calls update that same row. The
  // primary key on id (the Google sub) makes duplicates impossible.
  const { data: upsertedUser, error: upsertUserError } = await service
    .from("users")
    .upsert(
      {
        id: claims.sub,
        email: claims.email,
        full_name: claims.name,
        avatar_url: claims.avatarUrl,
      },
      { onConflict: "id" },
    )
    .select("created_at, updated_at")
    .single();
  if (upsertUserError) {
    return json({ error: "failed to persist user" }, 500, req);
  }

  // First call within a login session inserts one row; repeat calls bump
  // last_seen_at instead of inserting.
  const { error: upsertSessionError } = await service
    .from("user_sessions")
    .upsert(
      {
        user_id: claims.sub,
        session_id: claims.sid,
        last_seen_at: new Date().toISOString(),
      },
      { onConflict: "user_id,session_id" },
    );
  if (upsertSessionError) {
    return json({ error: "failed to persist session" }, 500, req);
  }

  // Total session count plus the newest session's created_at (last login).
  const { data: sessions, count, error: sessionsError } = await service
    .from("user_sessions")
    .select("created_at", { count: "exact" })
    .eq("user_id", claims.sub)
    .order("created_at", { ascending: false })
    .limit(1);
  if (sessionsError || !sessions || sessions.length === 0 || count === null) {
    return json({ error: "failed to load session stats" }, 500, req);
  }

  return json(
    {
      id: claims.sub,
      email: claims.email,
      full_name: claims.name,
      avatar_url: claims.avatarUrl,
      created_at: upsertedUser.created_at,
      updated_at: upsertedUser.updated_at,
      session_count: count,
      last_login_at: sessions[0].created_at,
    },
    200,
    req,
  );
}

if (import.meta.main) {
  Deno.serve(handler);
}
