import { bookEvents, getDb } from "@flipbook/db";
import { getBook } from "@/lib/books";

/**
 * Reader event ingest.
 *
 * Accepts a batch, because the viewer sends one `sendBeacon` when a tab closes
 * rather than a request per page. A forty-page read is one round trip.
 *
 * Deliberately cheap and deliberately forgiving: this is called from a book
 * embedded on someone else's site, so it must never block the reader, never
 * need a cookie, and never fail loudly. A dropped analytics event is worth far
 * less than a broken page.
 */

export const runtime = "nodejs";

/** One tab cannot legitimately produce more than this in a session. */
const MAX_BATCH = 200;
/** Anything longer is a tab left open overnight, not a page being read. */
const MAX_DWELL_MS = 10 * 60 * 1000;

type Incoming = {
  sessionId?: unknown;
  events?: unknown;
};

type Kind = "open" | "page" | "close";

const isKind = (value: unknown): value is Kind =>
  value === "open" || value === "page" || value === "close";

/** Host only. The full referring URL is more than we need and more than we should keep. */
function referrerHost(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).host || null;
  } catch {
    return null;
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;

  let body: Incoming;
  try {
    body = (await request.json()) as Incoming;
  } catch {
    return Response.json({ error: "Malformed body." }, { status: 400 });
  }

  const sessionId = typeof body.sessionId === "string" ? body.sessionId.slice(0, 64) : null;
  const incoming = Array.isArray(body.events) ? body.events.slice(0, MAX_BATCH) : [];
  if (!sessionId || incoming.length === 0) {
    return Response.json({ error: "Nothing to record." }, { status: 400 });
  }

  const book = await getBook(slug);
  // Unknown slug: accept silently. A 404 here would show up in the reader's
  // console on someone else's site for no benefit to anyone.
  if (!book) return new Response(null, { status: 204 });

  const referrer = referrerHost(request.headers.get("referer"));

  const rows = incoming.flatMap((raw) => {
    const event = raw as Record<string, unknown>;
    if (!isKind(event.kind)) return [];
    const page =
      typeof event.page === "number" && Number.isInteger(event.page) && event.page >= 0
        ? Math.min(event.page, 100_000)
        : null;
    const dwell =
      typeof event.dwellMs === "number" && event.dwellMs > 0
        ? Math.min(Math.round(event.dwellMs), MAX_DWELL_MS)
        : null;
    return [
      {
        bookId: book.id,
        sessionId,
        kind: event.kind,
        page,
        dwellMs: dwell,
        referrer,
      },
    ];
  });

  if (rows.length === 0) return new Response(null, { status: 204 });

  try {
    const db = await getDb();
    await db.insert(bookEvents).values(rows);
  } catch {
    // Swallowed on purpose — see the note at the top.
    return new Response(null, { status: 204 });
  }

  return new Response(null, { status: 204 });
}
