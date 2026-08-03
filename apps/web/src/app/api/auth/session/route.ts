import { NextResponse } from "next/server";
import { currentUser, rotateSession, sessionCookie, signOut } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Who am I? Used by the shelf and the nav.
 *
 * Also where a session token gets rotated, because this is asked on every page load
 * and it is one of the few places a cookie can actually be written. A stolen cookie
 * stops working the next time the real browser opens a page.
 */
export async function GET(): Promise<NextResponse> {
  const user = await currentUser();

  const response = NextResponse.json(
    { email: user?.email ?? null },
    { headers: { "Cache-Control": "private, no-store" } },
  );

  // Only for a session that resolved — rotating on a dead cookie would be writing
  // a token nothing points at.
  if (user) {
    const fresh = await rotateSession();
    if (fresh) response.cookies.set(sessionCookie(fresh));
  }

  return response;
}

export async function DELETE(): Promise<NextResponse> {
  await signOut();
  return new NextResponse(null, { status: 204 });
}
