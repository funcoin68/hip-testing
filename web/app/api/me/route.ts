// Session introspection for the client (HIP-48): the page fetches this on
// mount instead of reading localStorage. 401 = signed out.
//
// HIP-51: alongside the user profile it returns a short-lived (10 min)
// accessToken — the same HMAC token format, minted from the verified cookie
// session — so browser JS can call the /me edge function (the httpOnly
// cookie itself is unreachable from JS). The cookie stays the root
// credential; the short expiry limits replay of the access token.

import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, mintSession, verifySession } from "@/lib/session";

const ACCESS_TOKEN_TTL_S = 600;

export async function GET(req: NextRequest): Promise<NextResponse> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const secret = process.env.SESSION_SECRET;
  if (!token || !secret) {
    return NextResponse.json({ error: "not signed in" }, { status: 401 });
  }
  const user = await verifySession(token, secret);
  if (!user) {
    return NextResponse.json({ error: "not signed in" }, { status: 401 });
  }
  const accessToken = await mintSession(user, secret, ACCESS_TOKEN_TTL_S);
  return NextResponse.json({ user, accessToken });
}
