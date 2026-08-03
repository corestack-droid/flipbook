import { NextResponse } from "next/server";
import { desc, eq, sql } from "drizzle-orm";
import { books, getDb, rows } from "@flipbook/db";
import { createBook, UploadError } from "@/lib/books";
import { workspaceFrom } from "@/lib/workspace";
import { checkUploadQuota } from "@/lib/throttle";
import { currentUser } from "@/lib/auth";
import { createStorage } from "@flipbook/core/config";
import { keys, revisionToken, stamp } from "@flipbook/core";

export const runtime = "nodejs";
// Uploads write to storage and the database; nothing here is cacheable.
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const form = await request.formData();
    const file = form.get("file");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "No file uploaded." }, { status: 400 });
    }

    const workspace = workspaceFrom(request);
    const quota = await checkUploadQuota(workspace);
    if (!quota.ok) {
      return NextResponse.json(
        {
          error: `That is a lot of books in an hour. Try again in ${quota.retryAfterMinutes} minutes.`,
        },
        { status: 429, headers: { "Retry-After": String(quota.retryAfterMinutes * 60) } },
      );
    }

    const book = await createBook(file, workspace);
    return NextResponse.json(
      { slug: book.slug, status: book.status, title: book.title },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof UploadError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("upload failed:", error);
    return NextResponse.json(
      { error: "Could not process that upload." },
      { status: 500 },
    );
  }
}

/**
 * `GET /api/books` — the shelf.
 *
 * Scoped to the calling workspace. Read counts join in from `book_events` in
 * the same pass; the shelf is the first surface where those numbers do any
 * work, so it would be silly to make it N+1 requests to get them.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const user = await currentUser();
  const workspace = workspaceFrom(request);
  // Signed in, the shelf is the account's. Signed out, it is this browser's.
  // Never both: mixing them would show a claimable book twice and make the
  // claim banner lie about how many there are.
  const scope = user
    ? sql`b.owner_id = ${user.id}`
    : workspace
      ? sql`b.workspace_id = ${workspace} AND b.owner_id IS NULL`
      : null;
  if (!scope) return NextResponse.json({ books: [] });

  const storage = await createStorage();
  /*
   * Stamped with the row's own timestamp. The cover key never changes, so without this a
   * replaced PDF leaves the old cover on the shelf — cached, immutable, for a year.
   */
  const coverUrl = (slug: string, at: Date | null) =>
    stamp(storage.url(keys.page(slug, 0, "thumb")), at ? revisionToken(at) : null);

  const db = await getDb();
  const shelf = rows<{
    slug: string;
    title: string | null;
    filename: string | null;
    page_count: number | null;
    status: string;
    theme: { palette?: string; effect?: string } | null;
    created_at: string;
    updated_at: string;
    reads: string;
    password_hash: string | null;
  }>(
    await db.execute(sql`
      SELECT b.slug, b.title, b.filename, b.page_count, b.status, b.theme, b.created_at, b.updated_at,
             b.password_hash,
             coalesce(e.reads, 0) AS reads
      FROM books b
      LEFT JOIN (
        SELECT book_id, count(DISTINCT session_id) AS reads
        FROM book_events
        GROUP BY book_id
      ) e ON e.book_id = b.id
      WHERE ${scope}
      ORDER BY b.created_at DESC
      LIMIT 200
    `),
  );

  return NextResponse.json(
    {
      books: shelf.map((row) => ({
        slug: row.slug,
        title: row.title ?? row.filename ?? "Untitled",
        pageCount: row.page_count ?? 0,
        status: row.status,
        palette: row.theme?.palette ?? null,
        reads: Number(row.reads ?? 0),
        // Whether, never the hash itself.
        protected: Boolean(row.password_hash),
        // The cover, derived rather than read.
        //
        // The key is deterministic, so a shelf of 200 books costs no storage
        // round-trips — reading each manifest to find page one would.
        //
        // Null for a protected book on purpose: its assets are behind the unlock
        // gate, so the URL would answer 401 and render as a broken image. The
        // shelf shows a lock plate instead, which is also the more honest tile.
        cover:
          row.status === "ready" && !row.password_hash
            ? coverUrl(row.slug, new Date(row.updated_at ?? row.created_at))
            : null,
        createdAt: row.created_at,
      })),
    },
    {
      headers: {
        // A signed-in shelf must not be cached at all: the cookie decides the
        // body and `Vary: Cookie` is too blunt to be reliable across proxies.
        "Cache-Control": user ? "private, no-store" : "private, max-age=10",
        // Load-bearing. The body depends entirely on this header, so without it
        // any cache — including the browser's own — will hand one workspace the
        // shelf it already fetched for another.
        Vary: "X-Flipbook-Workspace",
      },
    },
  );
}
