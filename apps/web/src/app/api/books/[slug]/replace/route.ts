import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb, renderJobs } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { IMMUTABLE, keys } from "@flipbook/core";
import { getBook, readPdfBytes, UploadError } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { checkUploadQuota } from "@/lib/throttle";
import { workspaceFrom } from "@/lib/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Swap the document behind a book, keeping its link.
 *
 * The link is the product (SPEC.md §1.2), which makes this the difference between
 * "fix the typo" and "start again and re-send everyone a new URL". Without it the
 * only way to correct a published catalogue was a fresh upload on a fresh slug —
 * so every QR code already printed, every link already pasted, pointed at the
 * version with the mistake in it.
 *
 * Everything the owner chose is kept: slug, title, subtitle, theme, palette,
 * logo, password, and the reader analytics already collected. The worker re-renders
 * from `book.theme`, so the look survives a replace without being re-applied.
 *
 * The pages do not. Old page images are deleted rather than overwritten, because
 * a shorter document would otherwise leave the tail of the previous one in storage
 * — unreferenced by the new manifest, but paid for, and served to anyone who kept
 * an old URL.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  // A re-render costs exactly what an upload costs, so it draws on the same
  // budget. Otherwise this endpoint is a way around the upload limit.
  const quota = await checkUploadQuota(workspaceFrom(request));
  if (!quota.ok) {
    return NextResponse.json(
      { error: "Too many uploads for now. Try again in an hour." },
      { status: 429, headers: { "Retry-After": String(quota.retryAfterMinutes * 60) } },
    );
  }

  let file: File | null = null;
  try {
    const form = await request.formData();
    const value = form.get("file");
    if (value instanceof File) file = value;
  } catch {
    return NextResponse.json({ error: "Expected a file upload." }, { status: 400 });
  }
  if (!file) return NextResponse.json({ error: "No file uploaded." }, { status: 400 });

  let bytes: Uint8Array;
  try {
    bytes = await readPdfBytes(file);
  } catch (error) {
    if (error instanceof UploadError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "That file could not be read." }, { status: 400 });
  }

  const storage = await createStorage();

  // Only the pages. `logo-*.webp` lives under the same prefix and belongs to the
  // book, not to the document — deleting the whole prefix would silently strip a
  // logo somebody uploaded, and the manifest would come back pointing at a 404.
  await storage.delete(`books/${slug}/pages/`);

  // Source first: the worker looks for it the moment the job is visible, so
  // writing the row before the file would race.
  await storage.put({
    key: keys.source(slug),
    body: bytes,
    contentType: "application/pdf",
    cacheControl: IMMUTABLE,
  });

  const db = await getDb();
  await db
    .update(books)
    .set({
      filename: file.name,
      // Cleared rather than left stale: until the render finishes, the old count
      // is a lie, and the shelf and the OG card both read it.
      pageCount: null,
      status: "pending",
      error: null,
      updatedAt: new Date(),
    })
    .where(eq(books.id, book.id));

  // A new row rather than a reset one, so a book's render history survives — and
  // `getJobProgress` reads the newest, which is what makes that safe.
  await db.insert(renderJobs).values({ bookId: book.id });

  return NextResponse.json({ slug, status: "pending", filename: file.name });
}
