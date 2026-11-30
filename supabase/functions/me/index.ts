// /me — persist the signed-in user (upsert on users.id) and their login
// session (upsert on user_sessions.(user_id, session_id)), then return the
// profile plus session stats. The session_id comes from the access token's
// `session_id` claim: stable across token refreshes within one login, new
// on each fresh login.
//
// Auth: verify_jwt = true at the gateway (supabase/config.toml) rejects
// bad tokens before this code runs; the getUser call below re-validates
// against the auth server as defense in depth. Both paths return 401 with
// no user data.

import { createClient } from "jsr:@supabase/supabase-js@2";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// The token is already verified by auth.getUser before this is called, so
// decoding the payload without re-verifying the signature is safe.
function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) return {};
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    return JSON.parse(atob(padded));
  } catch {
    return {};
  }
}

Deno.serve(async (req: Request) => {
  const authHeader = req.headers.get("Authorization");
  const bearer = authHeader?.match(/^Bearer (.+)$/);
  if (!bearer) {
    return json({ error: "missing or invalid Authorization bearer token" }, 401);
  }
  const token = bearer[1];

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return json({ error: "server misconfigured" }, 500);
  }

  // Validate signature, expiry, and that this is a user token.
  const authClient = createClient(supabaseUrl, anonKey);
  const { data: userData, error: userError } = await authClient.auth.getUser(
    token,
  );
  if (userError || !userData.user) {
    return json({ error: "invalid or expired token" }, 401);
  }
  const user = userData.user;

  const sessionId = decodeJwtPayload(token).session_id;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return json({ error: "token has no session_id claim" }, 401);
  }

  const service = createClient(supabaseUrl, serviceRoleKey);

  const fullName = user.user_metadata?.full_name ??
    user.user_metadata?.name ?? null;
  const avatarUrl = user.user_metadata?.avatar_url ??
    user.user_metadata?.picture ?? null;

  // First call inserts one row; later calls update that same row. The
  // primary key on id makes duplicates impossible.
  const { data: upsertedUser, error: upsertUserError } = await service
    .from("users")
    .upsert(
      {
        id: user.id,
        email: user.email,
        full_name: fullName,
        avatar_url: avatarUrl,
      },
      { onConflict: "id" },
    )
    .select("created_at, updated_at")
    .single();
  if (upsertUserError) {
    return json({ error: "failed to persist user" }, 500);
  }

  // First call within a login session inserts one row; repeat calls bump
  // last_seen_at instead of inserting.
  const { error: upsertSessionError } = await service
    .from("user_sessions")
    .upsert(
      {
        user_id: user.id,
        session_id: sessionId,
        last_seen_at: new Date().toISOString(),
      },
      { onConflict: "user_id,session_id" },
    );
  if (upsertSessionError) {
    return json({ error: "failed to persist session" }, 500);
  }

  // Total session count plus the newest session's created_at (last login).
  const { data: sessions, count, error: sessionsError } = await service
    .from("user_sessions")
    .select("created_at", { count: "exact" })
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(1);
  if (sessionsError || !sessions || sessions.length === 0 || count === null) {
    return json({ error: "failed to load session stats" }, 500);
  }

  return json(
    {
      id: user.id,
      email: user.email,
      full_name: fullName,
      avatar_url: avatarUrl,
      created_at: upsertedUser.created_at,
      updated_at: upsertedUser.updated_at,
      session_count: count,
      last_login_at: sessions[0].created_at,
    },
    200,
  );
});
