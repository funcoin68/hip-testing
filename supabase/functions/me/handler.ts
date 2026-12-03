// Request handler for the /me edge function. Lives in its own module (not
// index.ts) so index.test.ts can import it without triggering the top-level
// Deno.serve() in index.ts. See index.ts for the auth and CORS design notes.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { verifyUserToken } from "./token.ts";
import { jsonBodyResponse } from "../_shared/compress.ts";

export function corsHeaders(req: Request): Record<string, string> {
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

// Exported for the HIP-99 tests: the response-construction seam (gzip over
// 1KB via the shared helper; CORS headers untouched).
export function json(body: unknown, status: number, req: Request): Promise<Response> {
  return jsonBodyResponse(JSON.stringify(body), status, req, {
    "Content-Type": "application/json",
    ...corsHeaders(req),
  });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "GET") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, OPTIONS", ...corsHeaders(req) },
    });
  }

  const token = req.headers.get("x-user-token");
  if (!token) {
    return json({ error: "missing x-user-token" }, 401, req);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const sessionSecret = Deno.env.get("SESSION_SECRET");
  if (!supabaseUrl || !serviceRoleKey || !sessionSecret) {
    // Names only, never values — makes "server misconfigured" self-diagnosing
    // from the function logs instead of a silent 500.
    const missing = [
      supabaseUrl ? null : "SUPABASE_URL",
      serviceRoleKey ? null : "SUPABASE_SERVICE_ROLE_KEY",
      sessionSecret ? null : "SESSION_SECRET",
    ].filter(Boolean);
    console.error(`missing required env var(s): ${missing.join(", ")}`);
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
