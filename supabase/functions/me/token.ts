// Token verification for the /me edge function (HIP-51).
//
// This is a Deno port of mintSession/verifySession in web/lib/session.ts —
// same token format, same SESSION_SECRET. The two verifiers MUST evolve
// together: the shared contract is the payload shape
//   { sub, email, name, avatarUrl, sid, exp, typ }
// and the expiry rule (exp in epoch seconds). typ is the token boundary:
// "web-access" tokens (minted by /api/me with a 10-min TTL) may call this
// function; "session" tokens (the httpOnly cookie credential) may not, so a
// leaked cookie token does not grant full-lifetime API access. Behavioral
// tests for this module live in token.test.ts — change both sides together
// and keep the tests green.

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface UserTokenClaims {
  sub: string;
  email: string;
  name: string;
  avatarUrl: string | null; // null when Google omits the picture claim
  sid: string;
  exp: number;
  typ: string;
}

function base64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Returns the claims when the token is well-formed, correctly signed,
// unexpired, and minted as a "web-access" token; null otherwise. Never
// throws on malformed input.
export async function verifyUserToken(
  token: string,
  secret: string,
): Promise<UserTokenClaims | null> {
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
    !(typeof claims.avatarUrl === "string" || claims.avatarUrl === null) ||
    typeof claims.sid !== "string" ||
    claims.sid.length === 0 ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 < Date.now() ||
    claims.typ !== "web-access"
  ) {
    return null;
  }
  return claims as UserTokenClaims;
}
