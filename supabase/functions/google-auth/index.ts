// Google OAuth sign-in for the Whale Tracker web app (HIP-48).
//
// Routes:
//   GET .../google-auth/start    -> 302 to the Google authorize URL
//   GET .../google-auth/callback -> code exchange + id_token validation, then
//      302 to ${APP_URL}/auth/callback?session=<signed token>
//
// Every failure is a visible non-2xx response — never a silent redirect.
// Secrets come from `supabase secrets set` only; nothing is hardcoded.
// Manual setup steps: docs/google-signin-setup.md.

const enc = new TextEncoder();
const SESSION_TTL_S = 24 * 3600;

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return base64url(new Uint8Array(sig));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function errorPage(status: number, title: string, detail: string): Response {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in error</title></head>` +
    `<body style="font-family:system-ui,sans-serif;background:#0a0f1a;color:#e8edf5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">` +
    `<div style="max-width:480px;padding:24px"><h1 style="font-size:20px">${escapeHtml(title)}</h1>` +
    `<p style="color:#8f8f8f">${escapeHtml(detail)}</p>` +
    `<p style="color:#8f8f8f">Close this tab and try signing in again from the app.</p></div></body></html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function requireEnv(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

// The public URL of this function's /callback route, derived from the request
// that hit /start (Supabase serves functions at
// https://<project-ref>.supabase.co/functions/v1/google-auth/<route>).
function callbackUrl(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/start$/, "/callback")}`;
}

// Stateless CSRF state: a random nonce plus its HMAC, so the callback can
// verify the state without any server-side storage.
async function makeState(secret: string): Promise<string> {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  return `${nonce}.${await hmac(nonce, secret)}`;
}

async function checkState(state: string, secret: string): Promise<boolean> {
  const dot = state.lastIndexOf(".");
  if (dot <= 0) return false;
  const nonce = state.slice(0, dot);
  const sig = state.slice(dot + 1);
  return safeEqual(sig, await hmac(nonce, secret));
}

async function start(url: URL): Promise<Response> {
  const q = new URLSearchParams({
    client_id: requireEnv("GOOGLE_CLIENT_ID"),
    redirect_uri: callbackUrl(url),
    response_type: "code",
    scope: "openid email profile",
    state: await makeState(requireEnv("SESSION_SECRET")),
  });
  return new Response(null, {
    status: 302,
    headers: { Location: `https://accounts.google.com/o/oauth2/v2/auth?${q}` },
  });
}

async function callback(url: URL): Promise<Response> {
  const googleError = url.searchParams.get("error");
  if (googleError) {
    return errorPage(400, "Google sign-in was not completed", `Google returned: ${googleError}`);
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return errorPage(
      400,
      "Invalid OAuth callback",
      "The callback is missing the authorization code or state parameter.",
    );
  }
  const secret = requireEnv("SESSION_SECRET");
  if (!(await checkState(state, secret))) {
    return errorPage(400, "Invalid OAuth callback", "State mismatch — restart sign-in from the app.");
  }

  // Exchange the authorization code for tokens.
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: requireEnv("GOOGLE_CLIENT_ID"),
      client_secret: requireEnv("GOOGLE_CLIENT_SECRET"),
      redirect_uri: callbackUrl(url),
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) {
    const detail = await tokenRes.text();
    return errorPage(
      502,
      "Google token exchange failed",
      `Google responded ${tokenRes.status}: ${detail.slice(0, 500)}`,
    );
  }
  const tokens = await tokenRes.json();
  const idToken = tokens.id_token;
  if (!idToken || typeof idToken !== "string") {
    return errorPage(502, "Google token exchange failed", "No id_token in the token response.");
  }

  // Validate the id_token via Google's tokeninfo endpoint (v1; JWKS signature
  // verification is a noted follow-up).
  const infoRes = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
  );
  if (!infoRes.ok) {
    return errorPage(502, "Google token validation failed", `tokeninfo responded ${infoRes.status}`);
  }
  const info = await infoRes.json();
  if (info.aud !== requireEnv("GOOGLE_CLIENT_ID")) {
    return errorPage(502, "Google token validation failed", "id_token audience mismatch.");
  }
  if (!info.email) {
    return errorPage(502, "Google token validation failed", "id_token carries no email claim.");
  }

  // Mint the session token: base64url(payload).base64url(HMAC-SHA256(payload)).
  // Verified by the web app's /auth/callback route with the same SESSION_SECRET.
  const payload = {
    name: info.name ?? info.email,
    email: info.email,
    avatarUrl: info.picture ?? "",
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S,
  };
  const payloadB64 = base64url(enc.encode(JSON.stringify(payload)));
  const session = `${payloadB64}.${await hmac(payloadB64, secret)}`;

  const appUrl = requireEnv("APP_URL").replace(/\/+$/, "");
  return new Response(null, {
    status: 302,
    headers: { Location: `${appUrl}/auth/callback?session=${session}` },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  if (url.pathname.endsWith("/start")) return start(url);
  if (url.pathname.endsWith("/callback")) return callback(url);
  return errorPage(404, "Not found", "Unknown route. Use /start to begin Google sign-in.");
});
