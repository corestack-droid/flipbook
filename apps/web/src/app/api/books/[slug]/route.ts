import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { getBook, getJobProgress, manifestUrl } from "@/lib/books";
import { isProtected, isUnlocked } from "@/lib/protect";
import { canEdit } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Polled by the upload UI while the worker renders. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);

  if (!book) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  const { progress, total } = await getJobProgress(book.id);

  // A locked book reports its state but not where to read it. The manifest URL
  // points at storage, which for a public bucket is the document itself — so
  // handing it to an unauthenticated poller would route around the password.
  const locked = isProtected(book) && !(await isUnlocked(book));

  return NextResponse.json({
    slug: book.slug,
    status: book.status,
    title: book.title,
    pageCount: book.pageCount,
    error: book.error,
    progress,
    total,
    protected: isProtected(book),
    manifest:
      book.status !== "ready"
        ? null
        : locked
          ? null
          : isProtected(book)
            ? `/api/books/${book.slug}/manifest`
            : await manifestUrl(book.slug),
  }, {
    // The body now depends on a cookie, so a shared cache must key on it.
    headers: { Vary: "Cookie" },
  });
}

/**
 * Delete a book.
 *
 * Until now the only way a book left the system was by expiring — an anonymous
 * upload after seven days, and a claimed one never. So a mistake was permanent,
 * which is a strange thing for a tool whose first step is "drop in a file".
 *
 * Gated by the same rule as editing: on a claimed book the owner and nobody
 * else; on an unclaimed one the slug is the credential, as everywhere else.
 *
 * Storage first, then the row — the same order the worker's sweep uses. The other
 * way round can orphan a prefix that nothing points at and nothing will find
 * again; this way the worst case is a row whose assets are already gone, which
 * reads as a failed render rather than as a leak.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  const storage = await createStorage();
  await storage.delete(`books/${slug}/`);

  const db = await getDb();
  // `render_jobs` and `book_events` cascade from the book row.
  await db.delete(books).where(eq(books.id, book.id));

  return NextResponse.json({ deleted: slug });
}
