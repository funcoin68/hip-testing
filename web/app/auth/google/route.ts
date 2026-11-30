// Google sign-in start route (HIP-49). Begins the OAuth flow: 302 to the
// Google authorize URL with this app's own /auth/callback as the redirect
// URI. Missing configuration is a visible 500 page — never a silent redirect.

import { NextRequest, NextResponse } from "next/server";
import { makeOAuthState } from "@/lib/session";

function errorPage(status: number, title: string, detail: string): NextResponse {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in error</title></head>` +
    `<body style="font-family:system-ui,sans-serif;background:#0a0f1a;color:#e8edf5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">` +
    `<div style="max-width:480px;padding:24px"><h1 style="font-size:20px">${title}</h1>` +
    `<p style="color:#8f8f8f">${detail}</p>` +
    `<p style="color:#8f8f8f"><a href="/" style="color:#22d3ee">Back to WhaleSonar</a></p></div></body></html>`;
  return new NextResponse(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const secret = process.env.SESSION_SECRET;
  if (!clientId || !secret) {
    return errorPage(
      500,
      "Google sign-in misconfigured",
      "GOOGLE_CLIENT_ID / SESSION_SECRET are not set on this deployment — see docs/google-signin-setup.md.",
    );
  }

  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${req.nextUrl.origin}/auth/callback`,
    response_type: "code",
    scope: "openid email profile",
    state: await makeOAuthState(secret),
  });
  return NextResponse.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`);
}
