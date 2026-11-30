// Sign-out (HIP-48): clears the session cookie. Idempotent.

import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/session";

export async function POST(): Promise<NextResponse> {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}
