import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb } from "@flipbook/db";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { hashPassword, readPassword, unlockCookie } from "@/lib/protect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Set or clear a book's read password.
 *
 * Owner-gated by the same rule as re-theming: on a claimed book, holding the
 * share link must not be enough to lock everyone else out of it — or to unlock
 * it. On an unclaimed book the slug is the credential, which is the anonymous
 * promise the rest of the product makes.
 *
 * Setting a password also unlocks it for whoever set it. Turning the lock on and
 * then being asked for the code you just chose is a small absurdity, and it is
 * the first thing anybody does after saving.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Expected JSON." }, { status: 400 });
  }

  const db = await getDb();

  // `null` is how the lock comes off — distinct from an absent field, which is a
  // malformed request rather than an instruction to unprotect.
  if (body.password === null) {
    await db
      .update(books)
      .set({ passwordHash: null, updatedAt: new Date() })
      .where(eq(books.id, book.id));
    const response = NextResponse.json({ protected: false });
    // The old unlock cookie is now signed with a hash that no longer exists, so
    // it is already inert; clearing it keeps the jar from filling with dead
    // cookies for every book anyone ever unlocked.
    response.cookies.delete(`fb_unlock_${slug}`);
    return response;
  }

  const password = readPassword(body.password);
  if (!password) {
    return NextResponse.json(
      { error: "Use at least 4 characters, or send null to remove the password." },
      { status: 400 },
    );
  }

  const passwordHash = hashPassword(password);
  await db.update(books).set({ passwordHash, updatedAt: new Date() }).where(eq(books.id, book.id));

  const response = NextResponse.json({ protected: true });
  response.cookies.set(unlockCookie(slug, passwordHash));
  return response;
}
