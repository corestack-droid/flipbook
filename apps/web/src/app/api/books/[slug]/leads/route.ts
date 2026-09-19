import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { books, getDb, leads } from "@flipbook/db";
import {
  AFTER_PAGES_MAX,
  AFTER_PAGES_MIN,
  DEFAULT_LEAD_GATE,
  type LeadGate,
} from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { normaliseEmail } from "@/lib/auth";
import { clientKey, recordAttempt, tooManyAttempts } from "@/lib/protect";
import { leadCookie, leadCookieName } from "@/lib/leads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Emails readers have given, and the form that asks for them.
 *
 * Worth being clear about what this is: a request at the door, not a lock. The
 * pages stay on public URLs, so anyone who wants to read without giving an address
 * can. Gating the assets would make it a password with a different label, and the
 * copy around it would then be lying about what the reader is agreeing to.
 *
 * Three verbs. `POST` is public and is a reader handing over an address. `GET` and
 * `DELETE` are the owner's — reading the list, and clearing it.
 */

/** Someone typing an address, not a machine enumerating them. */
const MAX_NAME = 120;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  // The scope, not a prefix, is what keeps this apart from the password brake.
  const key = clientKey(request, slug);
  if (await tooManyAttempts(key, "lead")) {
    return NextResponse.json(
      { error: "Too many attempts. Wait a minute and try again." },
      { status: 429, headers: { "Retry-After": "60" } },
    );
  }

  const book = await getBook(slug);
  if (!book || book.status !== "ready") {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }
  const gate = gateOf(book.leadGate);
  if (gate.mode === "off") {
    return NextResponse.json({ error: "This book is not asking for one." }, { status: 409 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Expected JSON." }, { status: 400 });
  }

  const email = normaliseEmail(body.email);
  if (!email) {
    await recordAttempt(key, "lead");
    return NextResponse.json({ error: "That does not look like an email address." }, { status: 400 });
  }
  const name =
    typeof body.name === "string" && body.name.trim().length > 0
      ? body.name.trim().slice(0, MAX_NAME)
      : null;

  const db = await getDb();
  const row = { bookId: book.id, email, name, referrer: hostOf(request.headers.get("referer")) };
  const target = [leads.bookId, leads.email];

  // Branching on whether there is a name, because there has to be something to
  // set. Drizzle throws "No values to set" on an `onConflictDoUpdate` whose `set`
  // resolves to nothing — and `{ name: undefined }` resolves to nothing. That made
  // every submission *without* a name answer 500 and store nothing, which is the
  // common case and the only case when asking for a name is switched off.
  //
  // An upsert when there is a name so a reader who filled it in on a later visit
  // is not stuck as a bare address; do-nothing otherwise, since a blank name must
  // not erase one already given.
  if (name) {
    await db.insert(leads).values(row).onConflictDoUpdate({ target, set: { name } });
  } else {
    await db.insert(leads).values(row).onConflictDoNothing({ target });
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set(leadCookie(slug));
  return response;
}

/**
 * The list, for the owner.
 *
 * `?format=csv` returns a download instead of JSON — a spreadsheet is where these
 * end up, and asking somebody to convert JSON first is a way of not really
 * shipping the feature.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse | Response> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  const db = await getDb();
  const rows = await db
    .select()
    .from(leads)
    .where(eq(leads.bookId, book.id))
    .orderBy(desc(leads.createdAt))
    .limit(5000);

  if (new URL(request.url).searchParams.get("format") === "csv") {
    const header = "name,email,referrer,collected\n";
    // Every line terminated, including the last. A file that ends mid-row is one
    // some parsers accept and others truncate.
    const body = rows
      .map(
        (row) =>
          [row.name ?? "", row.email, row.referrer ?? "", row.createdAt.toISOString()]
            .map(csv)
            .join(",") + "\n",
      )
      .join("");
    return new Response(header + body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${slug}-emails.csv"`,
        "Cache-Control": "private, no-store",
      },
    });
  }

  return NextResponse.json(
    {
      gate: gateOf(book.leadGate),
      total: rows.length,
      leads: rows.map((row) => ({
        name: row.name,
        email: row.email,
        referrer: row.referrer,
        collected: row.createdAt,
      })),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

/** Clear the list. Personal data somebody must be able to delete. */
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
  const gone = await db.delete(leads).where(eq(leads.bookId, book.id)).returning();
  return NextResponse.json({ deleted: gone.length });
}

/** Turn the gate on or off, and set what it says. */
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

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Expected JSON." }, { status: 400 });
  }

  const current = gateOf(book.leadGate);
  const next: LeadGate = {
    mode: body.mode === "before" || body.mode === "after" ? body.mode : "off",
    askName: typeof body.askName === "boolean" ? body.askName : current.askName,
    afterPages: readAfterPages(body.afterPages) ?? current.afterPages ?? 3,
    ...text("headline", body.headline, 120),
    ...text("note", body.note, 300),
  };

  const db = await getDb();
  await db
    .update(books)
    .set({ leadGate: next, updatedAt: new Date() })
    .where(and(eq(books.id, book.id)));

  const response = NextResponse.json({ gate: next });
  // Whoever just turned it on has plainly seen it; asking them for their own
  // address on the next page load would be absurd.
  if (next.mode !== "off") response.cookies.set(leadCookie(slug));
  else response.cookies.delete(leadCookieName(slug));
  return response;
}

const gateOf = (raw: LeadGate | null): LeadGate => ({ ...DEFAULT_LEAD_GATE, ...(raw ?? {}) });

/**
 * How many pages before the gate appears.
 *
 * Typed before coercing, for the reason `readPageIndex` exists: `Number(null)` is 0,
 * and a threshold of 0 would ask immediately — turning "after" into "before" without
 * anybody choosing that.
 */
function readAfterPages(raw: unknown): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  const value = Number(raw);
  if (!Number.isInteger(value)) return null;
  return Math.min(Math.max(value, AFTER_PAGES_MIN), AFTER_PAGES_MAX);
}

function text(key: string, value: unknown, max: number): Record<string, string> {
  if (typeof value !== "string") return {};
  const trimmed = value.trim().slice(0, max);
  return trimmed.length > 0 ? { [key]: trimmed } : {};
}

/** Host only — enough to know the channel, and not a record of the exact page. */
function hostOf(referer: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).host || null;
  } catch {
    return null;
  }
}

/** RFC 4180 enough: quote when it matters, double an embedded quote. */
function csv(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
