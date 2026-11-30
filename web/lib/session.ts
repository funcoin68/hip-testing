// Session signing + verification for the Whale Tracker web app.
//
// The web app itself runs the Google OAuth flow (HIP-49): /auth/google starts
// it, /auth/callback exchanges the code and mints
//   base64url(payloadJson).base64url(HMAC-SHA256(payloadJson, SESSION_SECRET))
// with payload = { sub, email, name, avatarUrl, sid, exp } — sub is the
// Google subject id (stable user identity), sid a per-login session id minted
// in /auth/callback. This module mints and verifies that token with Web
// Crypto only, so it works in both the Node and Edge runtimes (same
// constraint as middleware.ts). HMAC via crypto.subtle; verification is
// timing-safe. The /me edge function ports this verification to Deno
// (supabase/functions/me/token.ts) against the same SESSION_SECRET — the
// payload shape and expiry rule below are a shared contract, so any change
// here must be mirrored there (its token.test.ts is the executable check).

export interface SessionUser {
  sub: string; // Google subject id — stable user identity
  email: string;
  name: string;
  avatarUrl: string | null; // null when Google omits the picture claim
  sid: string; // per-login session id — new on each completed sign-in
  exp: number; // epoch seconds
  // Token boundary: "session" = httpOnly cookie credential, "web-access" =
  // short-lived browser token accepted only by the /me edge function.
  // Optional because cookies minted before the typ claim existed carry none.
  // verifySession (the cookie verifier) accepts "session"/undefined only —
  // a web-access token planted as the cookie is rejected, so the boundary
  // stays one-way; the edge function requires typ === "web-access".
  typ?: "session" | "web-access";
}

export const SESSION_COOKIE = "ws_session";

const enc = new TextEncoder();
const dec = new TextDecoder();

const SESSION_TTL_S = 24 * 3600;

function base64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

function hmacSignKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function hmacSign(data: string, secret: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacSignKey(secret), enc.encode(data));
  return base64urlEncode(new Uint8Array(sig));
}

// Returns the session user when the token is well-formed, correctly signed,
// and unexpired; null otherwise. Never throws on malformed input.
export async function verifySession(token: string, secret: string): Promise<SessionUser | null> {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);

  let sig: Uint8Array<ArrayBuffer>;
  let payloadJson: string;
  try {
    sig = base64urlDecode(sigB64);
    payloadJson = dec.decode(base64urlDecode(payloadB64));
  } catch {
    return null;
  }

  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), sig, enc.encode(payloadB64));
  if (!ok) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const user = parsed as Partial<SessionUser>;
  if (
    !user ||
    typeof user.sub !== "string" ||
    user.sub.length === 0 ||
    typeof user.email !== "string" ||
    typeof user.name !== "string" ||
    !(typeof user.avatarUrl === "string" || user.avatarUrl === null) ||
    typeof user.sid !== "string" ||
    user.sid.length === 0 ||
    typeof user.exp !== "number" ||
    user.exp * 1000 < Date.now() ||
    (user.typ !== undefined && user.typ !== "session")
  ) {
    return null;
  }
  return user as SessionUser;
}

// Mint a session token from a verified Google identity; verified by
// verifySession above with the same SESSION_SECRET. ttlS defaults to the
// cookie session lifetime; /api/me passes a short TTL plus
// typ: "web-access" for the browser-facing access token it hands to the /me
// edge function (cookie sessions keep the default typ: "session").
export async function mintSession(
  identity: {
    sub: string;
    email: string;
    name: string;
    avatarUrl: string | null;
    sid: string;
    typ?: "session" | "web-access";
  },
  secret: string,
  ttlS: number = SESSION_TTL_S,
): Promise<string> {
  const payload: SessionUser = {
    sub: identity.sub,
    email: identity.email,
    name: identity.name,
    avatarUrl: identity.avatarUrl,
    sid: identity.sid,
    exp: Math.floor(Date.now() / 1000) + ttlS,
    typ: identity.typ ?? "session",
  };
  const payloadB64 = base64urlEncode(enc.encode(JSON.stringify(payload)));
  return `${payloadB64}.${await hmacSign(payloadB64, secret)}`;
}

// Stateless CSRF state for the OAuth round trip: a random nonce plus its
// HMAC, so /auth/callback can verify the state without server-side storage.
export async function makeOAuthState(secret: string): Promise<string> {
  const nonce = base64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  return `${nonce}.${await hmacSign(nonce, secret)}`;
}

export async function checkOAuthState(state: string, secret: string): Promise<boolean> {
  const dot = state.lastIndexOf(".");
  if (dot <= 0) return false;
  const expected = await hmacSign(state.slice(0, dot), secret);
  const sig = state.slice(dot + 1);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
