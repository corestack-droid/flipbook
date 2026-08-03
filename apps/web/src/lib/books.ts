import { desc, eq } from "drizzle-orm";
import { books, getDb, renderJobs, type Book } from "@flipbook/db";
import { createStorage, siteUrl } from "@flipbook/core/config";
import { generateSlug } from "@flipbook/core/slug";
import { IMMUTABLE, keys, type Manifest } from "@flipbook/core";

/** How long an unclaimed anonymous book survives. See SPEC.md §1.1. */
export const ANONYMOUS_TTL_DAYS = 7;

export const MAX_UPLOAD_BYTES = 128 * 1024 * 1024;

export class UploadError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "UploadError";
    this.status = status;
  }
}

/**
 * Accept a PDF and queue it for rendering.
 *
 * No account required — a book exists before a user does, and gets claimed
 * later. That is the whole funnel (SPEC.md §1.1), so nothing here may depend on
 * auth.
 */
/**
 * Validate an uploaded PDF and hand back its bytes.
 *
 * Shared by the first upload and by replacing a document, so the two cannot drift
 * — a replace that accepted a 200MB file the original upload would have refused
 * is the same bug, one endpoint later.
 */
export async function readPdfBytes(file: File): Promise<Uint8Array> {
  if (file.size === 0) throw new UploadError("That file is empty.");
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new UploadError(
      `That file is ${(file.size / 1024 / 1024).toFixed(0)}MB — the limit is ${
        MAX_UPLOAD_BYTES / 1024 / 1024
      }MB.`,
      413,
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  // Trust the magic number over the declared MIME type, which browsers get
  // wrong often enough to matter.
  if (!hasPdfHeader(bytes)) {
    throw new UploadError("That does not look like a PDF.");
  }
  return bytes;
}

export async function createBook(file: File, workspaceId?: string | null): Promise<Book> {
  const bytes = await readPdfBytes(file);

  const db = await getDb();
  const storage = await createStorage();
  const slug = generateSlug();

  // Storage first: the worker will look for the source the moment the job is
  // visible, so writing the row before the file would race.
  await storage.put({
    key: keys.source(slug),
    body: bytes,
    contentType: "application/pdf",
    cacheControl: IMMUTABLE,
  });

  const expiresAt = new Date(Date.now() + ANONYMOUS_TTL_DAYS * 86_400_000);
  const [book] = await db
    .insert(books)
    .values({
      slug,
      workspaceId: workspaceId ?? null,
      title: titleFrom(file.name),
      filename: file.name,
      expiresAt,
      status: "pending",
    })
    .returning();

  await db.insert(renderJobs).values({ bookId: book.id });
  return book;
}

export async function getBook(slug: string): Promise<Book | null> {
  const db = await getDb();
  const [book] = await db.select().from(books).where(eq(books.slug, slug)).limit(1);
  return book ?? null;
}

export async function getJobProgress(
  bookId: string,
): Promise<{ progress: number; total: number | null }> {
  const db = await getDb();
  // Newest first, and that ordering is load-bearing. A book can have more than
  // one job row — a failed render that was retried, or a replaced document — and
  // an unordered `limit(1)` returns whichever the planner feels like. That would
  // let the progress bar read a *finished* job and sit at 100% while the render
  // that matters is at zero.
  const [job] = await db
    .select({ progress: renderJobs.progress, total: renderJobs.total })
    .from(renderJobs)
    .where(eq(renderJobs.bookId, bookId))
    .orderBy(desc(renderJobs.createdAt))
    .limit(1);
  return job ?? { progress: 0, total: null };
}

/** Public URL of a book's manifest, wherever storage happens to live. */
export async function manifestUrl(slug: string): Promise<string> {
  const storage = await createStorage();
  return storage.url(keys.manifest(slug));
}

export async function loadManifest(slug: string): Promise<Manifest | null> {
  const storage = await createStorage();
  const bytes = await storage.get(keys.manifest(slug));
  if (!bytes) return null;
  return JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
}

export const bookUrl = (slug: string) => `${siteUrl()}/b/${slug}`;
export const embedUrl = (slug: string) => `${siteUrl()}/embed/${slug}`;

function hasPdfHeader(bytes: Uint8Array): boolean {
  return (
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
  );
}

function titleFrom(filename: string): string {
  return filename.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim() || "Untitled";
}
