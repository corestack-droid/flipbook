import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb, renderJobs } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { keys } from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Try a failed render again.
 *
 * DEPLOY.md listed "failed renders cannot be retried" as a known dead end: a book
 * that failed was stuck as a draft for ever, with no path forward except uploading
 * the same file again on a new link. Most failures are not the document's fault —
 * a worker that was killed mid-render, a machine that ran out of memory, a queue
 * poisoned by a transient — and all of those succeed on a second attempt.
 *
 * The source is already in storage, so this is only a queue operation. If the
 * source is gone there is nothing to retry, and saying so is more use than
 * enqueueing a job that will fail the same way.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }
  if (book.status === "ready") {
    return NextResponse.json(
      { error: "This book has already rendered. Replace the PDF to change it." },
      { status: 409 },
    );
  }

  const storage = await createStorage();
  const source = await storage.get(keys.source(slug));
  if (!source) {
    return NextResponse.json(
      { error: "The original PDF is no longer stored. Replace it with the file instead." },
      { status: 409 },
    );
  }

  const db = await getDb();
  await db
    .update(books)
    .set({ status: "pending", error: null, updatedAt: new Date() })
    .where(eq(books.id, book.id));
  await db.insert(renderJobs).values({ bookId: book.id });

  return NextResponse.json({ slug, status: "pending" });
}
