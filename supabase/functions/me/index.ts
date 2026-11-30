// /me — persist the signed-in user (upsert on users.id) and their login
// session (upsert on user_sessions.(user_id, session_id)), then return the
// profile plus session stats.
//
// Auth (HIP-51): the web app runs its own Google OAuth flow (no Supabase
// Auth — portability requirement), so this function verifies the app-minted
// access token itself: base64url(payload).base64url(HMAC-SHA256(payload,
// SESSION_SECRET)) with payload = { sub, email, name, avatarUrl, sid, exp }.
// `sub` (Google subject id) is the users.id key; `sid` is minted once per
// completed sign-in, so reloads reuse it and bump last_seen_at instead of
// inserting. The gateway's verify_jwt = true (supabase/config.toml) only
// checks the anon key in Authorization; the HMAC check below is the real
// gate and runs before any DB client is created — bad tokens get 401 and
// write nothing.
//
// CORS: the browser calls this cross-origin from the app domain, so every
// response carries Access-Control-Allow-Origin: *. That is safe here because
// auth is a bearer header, not cookies.

import { createClient } from "jsr:@supabase/supabase-js@2";

const enc = new TextEncoder();
const dec = new TextDecoder();

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-user-token, content-type",
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function base64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface UserTokenClaims {
  sub: string;
  email: string;
  name: string;
  avatarUrl: string;
  sid: string;
  exp: number;
}

// Deno port of verifySession in web/lib/session.ts — same token format, same
// SESSION_SECRET. Returns the claims when the token is well-formed,
// correctly signed, and unexpired; null otherwise. Never throws on malformed
// input.
async function verifyUserToken(
  token: string,
  secret: string,
): Promise<UserTokenClaims | null> {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);

  let sig: Uint8Array;
  let payloadJson: string;
  try {
    sig = base64urlDecode(sigB64);
    payloadJson = dec.decode(base64urlDecode(payloadB64));
  } catch {
    return null;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    sig,
    enc.encode(payloadB64),
  );
  if (!ok) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const claims = parsed as Partial<UserTokenClaims>;
  if (
    !claims ||
    typeof claims.sub !== "string" ||
    claims.sub.length === 0 ||
    typeof claims.email !== "string" ||
    typeof claims.name !== "string" ||
    typeof claims.avatarUrl !== "string" ||
    typeof claims.sid !== "string" ||
    claims.sid.length === 0 ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 < Date.now()
  ) {
    return null;
  }
  return claims as UserTokenClaims;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const token = req.headers.get("x-user-token");
  if (!token) {
    return json({ error: "missing x-user-token" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const sessionSecret = Deno.env.get("SESSION_SECRET");
  if (!supabaseUrl || !serviceRoleKey || !sessionSecret) {
    return json({ error: "server misconfigured" }, 500);
  }

  // The real auth gate: verify signature, expiry, and claim shape BEFORE any
  // DB client exists, so invalid tokens can never write.
  const claims = await verifyUserToken(token, sessionSecret);
  if (!claims) {
    return json({ error: "invalid or expired token" }, 401);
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
    return json({ error: "failed to persist user" }, 500);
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
    return json({ error: "failed to persist session" }, 500);
  }

  // Total session count plus the newest session's created_at (last login).
  const { data: sessions, count, error: sessionsError } = await service
    .from("user_sessions")
    .select("created_at", { count: "exact" })
    .eq("user_id", claims.sub)
    .order("created_at", { ascending: false })
    .limit(1);
  if (sessionsError || !sessions || sessions.length === 0 || count === null) {
    return json({ error: "failed to load session stats" }, 500);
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
  );
});
