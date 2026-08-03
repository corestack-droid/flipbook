import { NextResponse } from "next/server";
import { consumeLoginToken, sessionCookie } from "@/lib/auth";
import { siteUrl } from "@flipbook/core/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/auth/callback` — spend the link, open the session, land on the shelf.
 *
 * A redirect rather than JSON: this URL is followed from a mail client, so the
 * only useful outcome is a page.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const token = new URL(request.url).searchParams.get("token");
  const consumed = await consumeLoginToken(token);

  if (!consumed) {
    return NextResponse.redirect(`${siteUrl()}/signin?expired=1`);
  }

  const response = NextResponse.redirect(`${siteUrl()}/shelf?welcome=1`);
  response.cookies.set(sessionCookie(consumed.sessionToken));
  return response;
}
