import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { backgroundById, DEFAULT_THEME, IMMUTABLE, keys, type Manifest, type Theme } from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The picture behind the book.
 *
 * Close cousin of the logo route, and deliberately so — same re-encode, same
 * content-hashed key, same dual write. What differs is what the image is for, and the
 * sizes follow from that: a stage backdrop is seen at full window size, so it is allowed
 * to be much larger than a logo, and it is never trimmed, because the empty space in a
 * backdrop is the part the book sits on.
 *
 * A `PATCH` with a preset id switches to one of the built-in treatments instead. Those
 * are CSS rather than images, so they cost nothing to store and nothing to fetch.
 */

/** A backdrop is a photograph; the ceiling is generous but not unbounded. */
const MAX_BYTES = 12 * 1024 * 1024;
/** Beyond this nobody can see the difference on a stage that is mostly covered. */
const MAX_WIDTH = 2560;
const MAX_HEIGHT = 1600;

const ACCEPTED = new Set(["image/png", "image/jpeg", "image/webp"]);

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

  let file: File | null = null;
  try {
    const form = await request.formData();
    const value = form.get("file");
    if (value instanceof File) file = value;
  } catch {
    return NextResponse.json({ error: "Expected a file upload." }, { status: 400 });
  }
  if (!file) return NextResponse.json({ error: "No file uploaded." }, { status: 400 });

  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: `That image is over ${MAX_BYTES / 1024 / 1024} MB.` },
      { status: 413 },
    );
  }
  if (!ACCEPTED.has(file.type)) {
    return NextResponse.json({ error: "Send a PNG, JPEG or WebP." }, { status: 415 });
  }

  let body: Buffer;
  try {
    const output = await sharp(Buffer.from(await file.arrayBuffer()))
      .resize({
        width: MAX_WIDTH,
        height: MAX_HEIGHT,
        fit: "inside",
        withoutEnlargement: true,
      })
      // Lower quality than a logo on purpose: this is a backdrop, most of it sits behind
      // and around a book, and the file is large enough that the difference between 82
      // and 74 is several hundred kilobytes on every read.
      .webp({ quality: 74 })
      .toBuffer();
    body = output;
  } catch {
    return NextResponse.json({ error: "That file could not be read as an image." }, { status: 400 });
  }

  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const key = `books/${slug}/background-${hash}.webp`;

  const storage = await createStorage();
  await storage.put({ key, body, contentType: "image/webp", cacheControl: IMMUTABLE });

  const url = storage.url(key);
  const previous = await writeTheme(slug, book.id, {
    backgroundUrl: url,
    backgroundPreset: null,
    backgroundColor: null,
  });
  if (previous && previous !== url) await removeIfOurs(previous, slug);

  return NextResponse.json({ backgroundUrl: url });
}

/** Choose a built-in treatment, or clear the background entirely. */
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

  const body = (await request.json().catch(() => null)) as { preset?: unknown } | null;
  const asked = typeof body?.preset === "string" ? body.preset : null;
  // Null clears; anything else must name a treatment that exists, or the viewer would
  // be handed an id it silently ignores and the panel would show a choice that is not on.
  if (asked !== null && !backgroundById(asked)) {
    return NextResponse.json({ error: "No such background." }, { status: 400 });
  }

  const previous = await writeTheme(slug, book.id, {
    backgroundPreset: asked,
    backgroundUrl: null,
    // Cleared for the same reason a colour clears these two: the background is one choice,
    // and whichever was made last is the one that should show.
    backgroundColor: null,
  });
  if (previous) await removeIfOurs(previous, slug);

  return NextResponse.json({ backgroundPreset: asked, backgroundUrl: null });
}

/**
 * Write into both places the theme lives, and report the uploaded image it replaced.
 *
 * The manifest is the viewer's only input, so the row alone changes nothing anyone can
 * see; the row is what survives a re-render.
 */
async function writeTheme(
  slug: string,
  bookId: string,
  patch: Pick<Theme, "backgroundUrl" | "backgroundPreset" | "backgroundColor">,
): Promise<string | null> {
  const db = await getDb();
  const [row] = await db.select({ theme: books.theme }).from(books).where(eq(books.id, bookId));
  const current = { ...DEFAULT_THEME, ...((row?.theme as Partial<Theme>) ?? {}) };
  const previous = current.backgroundUrl ?? null;

  await db
    .update(books)
    .set({ theme: { ...current, ...patch }, updatedAt: new Date() })
    .where(eq(books.id, bookId));

  const storage = await createStorage();
  const raw = await storage.get(keys.manifest(slug));
  if (raw) {
    const manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;
    manifest.theme = { ...manifest.theme, ...patch };
    await storage.put({
      key: keys.manifest(slug),
      body: new TextEncoder().encode(JSON.stringify(manifest)),
      contentType: "application/json",
      cacheControl: "public, max-age=60",
    });
  }

  return previous;
}

/** Delete a superseded backdrop, but only one of ours for this book. */
async function removeIfOurs(url: string, slug: string): Promise<void> {
  const match = /(books\/[^/]+\/background-[0-9a-f]{6,64}\.webp)$/.exec(url);
  if (!match || !match[1].startsWith(`books/${slug}/`)) return;
  const storage = await createStorage();
  await storage.delete(match[1]);
}
