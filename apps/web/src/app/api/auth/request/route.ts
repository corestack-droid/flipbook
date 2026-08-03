import { NextResponse } from "next/server";
import { normaliseEmail, requestLoginLink } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `POST /api/auth/request` — send a sign-in link.
 *
 * Always answers the same way, whether or not the address has an account and
 * whether or not it was rate-limited. Anything else turns this endpoint into a
 * way to ask "does this person use Quire?".
 */
export async function POST(request: Request): Promise<NextResponse> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const email = normaliseEmail(body.email);
  if (!email) {
    return NextResponse.json({ error: "That does not look like an email address." }, { status: 400 });
  }

  const result = await requestLoginLink(email);
  // `null` means throttled. Same response as success, on purpose.
  return NextResponse.json({ sent: true, ...(result?.devLink ? { devLink: result.devLink } : {}) });
}
