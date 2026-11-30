// Session verification for the Whale Tracker web app (HIP-48).
//
// The Supabase google-auth edge function mints
//   base64url(payloadJson).base64url(HMAC-SHA256(payloadJson, SESSION_SECRET))
// with payload = { name, email, avatarUrl, exp }. This module verifies that
// token with Web Crypto only, so it works in both the Node and Edge runtimes
// (same constraint as middleware.ts). HMAC verification via crypto.subtle is
// timing-safe; no manual string compare of signatures.

export interface SessionUser {
  name: string;
  email: string;
  avatarUrl: string;
  exp: number; // epoch seconds
}

export const SESSION_COOKIE = "ws_session";

const enc = new TextEncoder();
const dec = new TextDecoder();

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
    typeof user.name !== "string" ||
    typeof user.email !== "string" ||
    typeof user.avatarUrl !== "string" ||
    typeof user.exp !== "number" ||
    user.exp * 1000 < Date.now()
  ) {
    return null;
  }
  return user as SessionUser;
}
