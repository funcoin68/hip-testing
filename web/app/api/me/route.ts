// Session introspection for the client (HIP-48): the page fetches this on
// mount instead of reading localStorage. 401 = signed out.
//
// HIP-51: alongside the user profile it returns a short-lived (10 min)
// accessToken — same HMAC token format, minted from the verified cookie
// session with typ: "web-access" — so browser JS can call the /me edge
// function (the httpOnly cookie itself is unreachable from JS). The typ
// claim is the real boundary: the edge function rejects typ "session"
// tokens, so a leaked cookie token does not grant API access.

import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, mintSession, verifySession } from "@/lib/session";

const ACCESS_TOKEN_TTL_S = 600;

// The success response carries a bearer credential in the JSON body, so it
// must never be cached by a browser or intermediary.
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest): Promise<NextResponse> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const secret = process.env.SESSION_SECRET;
  if (!token || !secret) {
    return NextResponse.json({ error: "not signed in" }, { status: 401, headers: NO_STORE });
  }
  const user = await verifySession(token, secret);
  if (!user) {
    return NextResponse.json({ error: "not signed in" }, { status: 401, headers: NO_STORE });
  }
  const accessToken = await mintSession({ ...user, typ: "web-access" }, secret, ACCESS_TOKEN_TTL_S);
  return NextResponse.json({ user, accessToken }, { headers: NO_STORE });
}
