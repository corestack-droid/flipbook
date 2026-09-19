import { NextResponse } from "next/server";
import { getBook } from "@/lib/books";
import {
  clearAttempts,
  clientKey,
  isProtected,
  recordAttempt,
  tooManyAttempts,
  unlockCookie,
  verifyPassword,
} from "@/lib/protect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Enter a book's read password.
 *
 * Deliberately says as little as possible. A wrong password and a book that is
 * not protected both answer 401 with the same message: whether a given slug
 * exists and whether it is locked are not facts this endpoint should confirm to
 * someone guessing at URLs.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const denied = NextResponse.json({ error: "That password is not right." }, { status: 401 });
  // Per client: a per-book counter would let one guesser lock out every reader.
  const key = clientKey(request, slug);

  if (await tooManyAttempts(key)) {
    return NextResponse.json(
      { error: "Too many attempts. Wait a minute and try again." },
      { status: 429, headers: { "Retry-After": "60" } },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Expected JSON." }, { status: 400 });
  }
  if (typeof body.password !== "string") return denied;

  const book = await getBook(slug);
  if (!book || !isProtected(book) || !book.passwordHash) {
    await recordAttempt(key);
    return denied;
  }

  if (!verifyPassword(body.password, book.passwordHash)) {
    await recordAttempt(key);
    return denied;
  }

  await clearAttempts(key);
  const response = NextResponse.json({ ok: true });
  response.cookies.set(unlockCookie(slug, book.passwordHash));
  return response;
}
