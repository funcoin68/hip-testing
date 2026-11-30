// Behavioral tests for verifyUserToken (token.ts) — the security gate of the
// /me edge function. Run with: deno test supabase/functions/me/

import { verifyUserToken } from "./token.ts";

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(payloadB64: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payloadB64));
  return b64url(new Uint8Array(sig));
}

const SECRET = "test-secret";

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: "google-sub-123",
    email: "whale@example.com",
    name: "Whale",
    avatarUrl: "https://example.com/a.png",
    sid: "sid-1",
    exp: Math.floor(Date.now() / 1000) + 600,
    typ: "web-access",
    ...overrides,
  };
}

async function mint(payload: unknown, secret: string = SECRET): Promise<string> {
  const payloadB64 = b64url(enc.encode(JSON.stringify(payload)));
  return `${payloadB64}.${await sign(payloadB64, secret)}`;
}

Deno.test("valid web-access token verifies and returns its claims", async () => {
  const token = await mint(claims());
  const out = await verifyUserToken(token, SECRET);
  if (!out) throw new Error("expected claims, got null");
  if (out.sub !== "google-sub-123" || out.sid !== "sid-1") {
    throw new Error(`claims mismatch: ${JSON.stringify(out)}`);
  }
});

Deno.test("null avatarUrl (Google omitted picture) verifies", async () => {
  const token = await mint(claims({ avatarUrl: null }));
  const out = await verifyUserToken(token, SECRET);
  if (!out || out.avatarUrl !== null) {
    throw new Error(`expected avatarUrl null, got ${JSON.stringify(out)}`);
  }
});

Deno.test("bad signature is rejected", async () => {
  const payloadB64 = b64url(enc.encode(JSON.stringify(claims())));
  const token = `${payloadB64}.${await sign(payloadB64, "other-secret")}`;
  if (await verifyUserToken(token, SECRET)) throw new Error("accepted a bad signature");
});

Deno.test("expired token is rejected", async () => {
  const token = await mint(claims({ exp: Math.floor(Date.now() / 1000) - 60 }));
  if (await verifyUserToken(token, SECRET)) throw new Error("accepted an expired token");
});

Deno.test("missing sub is rejected", async () => {
  const token = await mint(claims({ sub: undefined }));
  if (await verifyUserToken(token, SECRET)) throw new Error("accepted a token without sub");
});

Deno.test("missing sid is rejected", async () => {
  const token = await mint(claims({ sid: undefined }));
  if (await verifyUserToken(token, SECRET)) throw new Error("accepted a token without sid");
});

Deno.test("cookie-session token (typ=session) is rejected", async () => {
  const token = await mint(claims({ typ: "session" }));
  if (await verifyUserToken(token, SECRET)) {
    throw new Error("accepted a session cookie token as an access token");
  }
});

Deno.test("token without typ is rejected", async () => {
  const token = await mint(claims({ typ: undefined }));
  if (await verifyUserToken(token, SECRET)) throw new Error("accepted a token without typ");
});

Deno.test("malformed base64 signature is rejected without throwing", async () => {
  const payloadB64 = b64url(enc.encode(JSON.stringify(claims())));
  if (await verifyUserToken(`${payloadB64}.!!!not-base64!!!`, SECRET)) {
    throw new Error("accepted a malformed signature");
  }
});

Deno.test("garbage tokens are rejected without throwing", async () => {
  for (const bad of ["", "no-dot-here", ".sig", "a.", "a.b.c", "💥.💥"]) {
    if (await verifyUserToken(bad, SECRET)) throw new Error(`accepted garbage: ${bad}`);
  }
});

Deno.test("non-JSON payload is rejected", async () => {
  const payloadB64 = b64url(enc.encode("not json at all"));
  const token = `${payloadB64}.${await sign(payloadB64, SECRET)}`;
  if (await verifyUserToken(token, SECRET)) throw new Error("accepted a non-JSON payload");
});
