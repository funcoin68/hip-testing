// Google OAuth callback route (HIP-49). Google redirects here after consent
// (or denial). This route exchanges the authorization code, validates the
// id_token, mints the session cookie, and sends the user home. Every failure
// is a visible error page — never a silent redirect, blank page, or loop.

import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, checkOAuthState, mintSession } from "@/lib/session";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function errorPage(status: number, title: string, detail: string): NextResponse {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in error</title></head>` +
    `<body style="font-family:system-ui,sans-serif;background:#0a0f1a;color:#e8edf5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">` +
    `<div style="max-width:480px;padding:24px"><h1 style="font-size:20px">${escapeHtml(title)}</h1>` +
    `<p style="color:#8f8f8f">${escapeHtml(detail)}</p>` +
    `<p style="color:#8f8f8f"><a href="/" style="color:#22d3ee">Back to WhaleSonar</a></p></div></body></html>`;
  return new NextResponse(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const params = req.nextUrl.searchParams;

  // Denied consent (or any Google-side error): surface it, stay signed out.
  const googleError = params.get("error");
  if (googleError) {
    return errorPage(400, "Google sign-in was not completed", `Google returned: ${googleError}`);
  }
  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state) {
    return errorPage(
      400,
      "Invalid OAuth callback",
      "The callback is missing the authorization code or state parameter.",
    );
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const secret = process.env.SESSION_SECRET;
  if (!clientId || !clientSecret || !secret) {
    return errorPage(
      500,
      "Google sign-in misconfigured",
      "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / SESSION_SECRET are not set on this deployment — see docs/google-signin-setup.md.",
    );
  }
  if (!(await checkOAuthState(state, secret))) {
    return errorPage(400, "Invalid OAuth callback", "State mismatch — restart sign-in from the app.");
  }

  // Exchange the authorization code for tokens.
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: `${req.nextUrl.origin}/auth/callback`,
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
  if (info.aud !== clientId) {
    return errorPage(502, "Google token validation failed", "id_token audience mismatch.");
  }
  if (!info.email) {
    return errorPage(502, "Google token validation failed", "id_token carries no email claim.");
  }
  if (!info.sub) {
    return errorPage(502, "Google token validation failed", "id_token carries no sub claim.");
  }

  // One sid per completed sign-in: reloads reuse the cookie's sid, so /me
  // bumps last_seen_at instead of inserting a new user_sessions row.
  const token = await mintSession(
    {
      sub: info.sub,
      name: info.name ?? info.email,
      email: info.email,
      avatarUrl: info.picture ?? null,
      sid: crypto.randomUUID(),
    },
    secret,
  );
  const res = NextResponse.redirect(new URL("/", req.url));
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 24 * 3600,
  });
  return res;
}
