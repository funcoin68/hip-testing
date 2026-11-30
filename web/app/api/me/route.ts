// Session introspection for the client (HIP-48): the page fetches this on
// mount instead of reading localStorage. 401 = signed out.

import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySession } from "@/lib/session";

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
  return NextResponse.json({ user });
}
