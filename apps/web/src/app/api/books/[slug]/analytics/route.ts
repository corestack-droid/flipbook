import { sql } from "drizzle-orm";
import { getDb, rows } from "@flipbook/db";
import { getBook, loadManifest } from "@/lib/books";
import { canViewAnalytics } from "@/lib/access";

/**
 * `GET /api/books/[slug]/analytics` — reader analytics as JSON.
 *
 * SPEC.md §2 names this as the thing the reference product is weakest at, and
 * an API as the answer, so the shape here is the product: a dashboard is one
 * consumer of this route, not the reason it exists.
 *
 * Every number comes from one pass over `book_events`. The interesting one is
 * `dropOff` — where readers stop — which is what a page-view total cannot tell
 * you and what actually changes what someone puts on page three.
 */

export const runtime = "nodejs";

/** Guard rails on `?days=`; a year of events is a report, not an API call. */
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return Response.json({ error: "Not found." }, { status: 404 });
  if (!(await canViewAnalytics(book))) {
    return Response.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  // `Number(null)` is 0, not NaN — reading the param straight into Number() made
  // an absent `?days=` clamp to a one-day window instead of the default.
  const raw = new URL(request.url).searchParams.get("days");
  const requested = raw === null ? Number.NaN : Number(raw);
  const days = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), MAX_DAYS)
    : DEFAULT_DAYS;

  const db = await getDb();
  const since = new Date(Date.now() - days * 86_400_000);
  // postgres-js will not bind a Date in a raw template — it wants a string and
  // an explicit cast, or it throws ERR_INVALID_ARG_TYPE at serialisation time.
  const from = since.toISOString();

  const [totals] = rows<{
    sessions: string;
    opens: string;
    page_views: string;
    dwell_ms: string | null;
  }>(await db.execute(sql`
    SELECT
      count(DISTINCT session_id)                            AS sessions,
      count(*) FILTER (WHERE kind = 'open')                 AS opens,
      count(*) FILTER (WHERE kind = 'page')                 AS page_views,
      coalesce(sum(dwell_ms), 0)                            AS dwell_ms
    FROM book_events
    WHERE book_id = ${book.id} AND created_at >= ${from}::timestamptz
  `));

  const perPage = rows<{
    page: number;
    views: string;
    sessions: string;
    dwell_ms: string | null;
  }>(await db.execute(sql`
    SELECT page,
           count(*)                        AS views,
           count(DISTINCT session_id)      AS sessions,
           coalesce(sum(dwell_ms), 0)      AS dwell_ms
    FROM book_events
    WHERE book_id = ${book.id} AND created_at >= ${from}::timestamptz
      AND kind = 'page' AND page IS NOT NULL
    GROUP BY page
    ORDER BY page
  `));

  const referrers = rows<{ referrer: string | null; sessions: string }>(await db.execute(sql`
    SELECT referrer, count(DISTINCT session_id) AS sessions
    FROM book_events
    WHERE book_id = ${book.id} AND created_at >= ${from}::timestamptz
    GROUP BY referrer
    ORDER BY sessions DESC
    LIMIT 20
  `));

  const daily = rows<{ day: string; sessions: string }>(await db.execute(sql`
    SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
           count(DISTINCT session_id)                           AS sessions
    FROM book_events
    WHERE book_id = ${book.id} AND created_at >= ${from}::timestamptz
    GROUP BY 1
    ORDER BY 1
  `));

  const manifest = await loadManifest(slug);
  const pageCount = manifest?.pageCount ?? book.pageCount ?? 0;
  const n = (value: string | number | null | undefined) => Number(value ?? 0);

  const pages = perPage.map((row) => ({
    page: row.page,
    views: n(row.views),
    sessions: n(row.sessions),
    dwellMs: n(row.dwell_ms),
  }));

  // Reach: the furthest page each session got to, as a share of the book.
  const [reach] = rows<{ completed: string; reached: string | null }>(await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE furthest >= ${Math.max(pageCount - 1, 0)}) AS completed,
      coalesce(avg(furthest), 0)                                       AS reached
    FROM (
      SELECT session_id, max(page) AS furthest
      FROM book_events
      WHERE book_id = ${book.id} AND created_at >= ${from}::timestamptz
        AND kind = 'page' AND page IS NOT NULL
      GROUP BY session_id
    ) s
  `));

  const sessions = n(totals?.sessions);
  const firstPage = pages[0]?.sessions ?? 0;

  return Response.json(
    {
      slug,
      title: book.title,
      pageCount,
      window: { days, since: since.toISOString() },
      totals: {
        sessions,
        opens: n(totals?.opens),
        pageViews: n(totals?.page_views),
        readingMs: n(totals?.dwell_ms),
      },
      completion: {
        /** Sessions that reached the last page. */
        completed: n(reach?.completed),
        rate: sessions ? n(reach?.completed) / sessions : 0,
        /** Mean furthest page reached, 0-based. */
        averageFurthestPage: Number(n(reach?.reached).toFixed(2)),
        /**
         * Share of readers lost after page one — the single number most worth
         * acting on, and the one a page-view total hides.
         */
        dropOffAfterFirstPage:
          firstPage && sessions ? Math.max(0, 1 - firstPage / sessions) : 0,
      },
      pages,
      referrers: referrers.map((row) => ({
        host: row.referrer ?? "direct",
        sessions: n(row.sessions),
      })),
      daily: daily.map((row) => ({ day: row.day, sessions: n(row.sessions) })),
    },
    {
      // Short: this is the one route where fresh matters more than cheap.
      headers: { "Cache-Control": "private, max-age=30" },
    },
  );
}
