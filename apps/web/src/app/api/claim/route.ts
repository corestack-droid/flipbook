import { NextResponse } from "next/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { books, getDb, rows, templates } from "@flipbook/db";
import { currentUser } from "@/lib/auth";
import { workspaceFrom } from "@/lib/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Claiming.
 *
 * Moves everything this browser made to the signed-in account. Two properties
 * matter and both are deliberate:
 *
 * 1. **Nothing merges silently.** GET reports what is claimable and POST does
 *    the work, so signing in on a colleague's laptop cannot quietly hand them
 *    your shelf — or hand you theirs.
 * 2. **Claiming controls editing, not reading.** Share links keep working
 *    untouched. `expiresAt` is cleared, which is the real prize: an unclaimed
 *    book is on a 7-day timer, and a claimed one is not.
 */

/** GET — what is on this browser that the account does not have? */
export async function GET(request: Request): Promise<NextResponse> {
  const workspace = workspaceFrom(request);
  const user = await currentUser();
  if (!workspace) return NextResponse.json({ signedIn: Boolean(user), claimable: [] });

  const db = await getDb();
  const claimable = rows<{ slug: string; title: string | null; page_count: number | null }>(
    await db.execute(sql`
      SELECT slug, title, page_count
      FROM books
      WHERE workspace_id = ${workspace} AND owner_id IS NULL
      ORDER BY created_at DESC
      LIMIT 200
    `),
  );

  return NextResponse.json(
    {
      signedIn: Boolean(user),
      email: user?.email ?? null,
      claimable: claimable.map((row) => ({
        slug: row.slug,
        title: row.title ?? "Untitled",
        pageCount: row.page_count ?? 0,
      })),
    },
    { headers: { Vary: "X-Flipbook-Workspace", "Cache-Control": "private, no-store" } },
  );
}

/** POST — do it. Requires both a session and the workspace that made them. */
export async function POST(request: Request): Promise<NextResponse> {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });

  const workspace = workspaceFrom(request);
  if (!workspace) return NextResponse.json({ error: "Nothing to claim." }, { status: 400 });

  const db = await getDb();

  // Only unowned rows. A book already claimed by someone else must not move,
  // even if this browser happens to hold the workspace id that made it.
  const claimed = await db
    .update(books)
    .set({ ownerId: user.id, expiresAt: null, updatedAt: new Date() })
    .where(and(eq(books.workspaceId, workspace), isNull(books.ownerId)))
    .returning();

  await db
    .update(templates)
    .set({ ownerId: user.id })
    .where(and(eq(templates.workspaceId, workspace), isNull(templates.ownerId)));

  return NextResponse.json({ claimed: claimed.length });
}
