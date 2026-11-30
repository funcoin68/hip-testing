// Landing route for the Google sign-in round trip (HIP-48).
// The Supabase edge function redirects here with ?session=<signed token>;
// we verify it, set the httpOnly session cookie, and send the user home.
// Any failure is a visible 401 page — never a silent redirect to signed-out.

import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySession } from "@/lib/session";

function errorPage(title: string, detail: string): NextResponse {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in error</title></head>` +
    `<body style="font-family:system-ui,sans-serif;background:#0a0f1a;color:#e8edf5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">` +
    `<div style="max-width:480px;padding:24px"><h1 style="font-size:20px">${title}</h1>` +
    `<p style="color:#8f8f8f">${detail}</p>` +
    `<p style="color:#8f8f8f"><a href="/" style="color:#22d3ee">Back to WhaleSonar</a></p></div></body></html>`;
  return new NextResponse(html, {
    status: 401,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const token = req.nextUrl.searchParams.get("session");
  if (!token) {
    return errorPage("Sign-in failed", "The callback carried no session token.");
  }
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    return errorPage(
      "Sign-in misconfigured",
      "SESSION_SECRET is not set on this deployment — see docs/google-signin-setup.md.",
    );
  }
  const user = await verifySession(token, secret);
  if (!user) {
    return errorPage("Sign-in failed", "The session token is invalid or has expired.");
  }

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
