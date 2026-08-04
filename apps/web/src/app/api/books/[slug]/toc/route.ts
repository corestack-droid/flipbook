import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { keys, type Manifest } from "@flipbook/core";
import { getBook, loadManifest } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { flatten, readToc } from "@/lib/toc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The contents list.
 *
 * Most PDFs arrive without an outline — none of the documents this was built against had
 * one — so for most books this is the only way the panel ever gets anything in it.
 *
 * Written to the book row as well as the manifest, like overlays and the theme. The
 * manifest is rebuilt from the PDF on every render, so a list kept only there would be
 * destroyed by replacing the document.
 */

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  const manifest = await loadManifest(slug);
  const authored = book.toc ?? null;

  return NextResponse.json({
    // Flattened for editing: the editor is one level deep, and an outline that came out
    // of a PDF may not be.
    entries: flatten(authored ?? manifest?.toc ?? []),
    /** Whether what is shown was written here or came out of the document. */
    authored: authored !== null,
    /** So the editor can offer to go back to it. */
    hasOutline: (manifest?.toc?.length ?? 0) > 0 && authored === null,
    pageCount: book.pageCount ?? manifest?.pageCount ?? 0,
  });
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }
  if (book.status !== "ready") {
    return NextResponse.json({ error: "Still rendering." }, { status: 409 });
  }

  const body = (await request.json().catch(() => null)) as { entries?: unknown } | null;
  const pageCount = book.pageCount ?? 0;
  if (pageCount === 0) {
    return NextResponse.json({ error: "This book has no pages yet." }, { status: 409 });
  }

  const entries = readToc(body?.entries, pageCount);
  if (!entries) {
    return NextResponse.json(
      { error: "Every entry needs a title and a page inside the book." },
      { status: 400 },
    );
  }

  await write(slug, book.id, entries);
  return NextResponse.json({ entries, authored: true });
}

/**
 * Go back to the PDF's own outline.
 *
 * Clearing the row is not the same as saving an empty list: null means "use whatever the
 * document says", and only a re-render can put that back into the manifest — so the
 * manifest keeps the current list until then rather than being emptied, which would take
 * the contents panel away from readers in the meantime.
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

  const db = await getDb();
  await db.update(books).set({ toc: null, updatedAt: new Date() }).where(eq(books.id, book.id));
  return NextResponse.json({ authored: false });
}

async function write(slug: string, bookId: string, entries: Manifest["toc"]): Promise<void> {
  const db = await getDb();
  await db.update(books).set({ toc: entries, updatedAt: new Date() }).where(eq(books.id, bookId));

  const storage = await createStorage();
  const raw = await storage.get(keys.manifest(slug));
  if (!raw) return;
  const manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;
  manifest.toc = entries;
  await storage.put({
    key: keys.manifest(slug),
    body: new TextEncoder().encode(JSON.stringify(manifest)),
    contentType: "application/json",
    cacheControl: "public, max-age=60",
  });
}
