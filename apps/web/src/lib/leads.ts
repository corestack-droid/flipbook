import { cookies } from "next/headers";
import type { Book } from "@flipbook/db";
import { DEFAULT_LEAD_GATE, type LeadGate } from "@flipbook/core";

/**
 * The email gate.
 *
 * Kept apart from `protect.ts` because the two are different in kind, and the
 * difference matters more than the shared shape. A password is a lock: the assets
 * are gated, the cookie is an HMAC of the hash, and forging it is the point of the
 * design. This is a request at the door — the pages stay on public URLs, and the
 * cookie is a plain marker meaning "already asked". Someone who clears it sees the
 * form again; someone who forges it reads the book, which they could have done
 * anyway.
 *
 * Writing it as if it were security would be worse than not having it: the copy in
 * the form tells a reader their address is the price of entry, and that should be
 * true rather than theatre in both directions.
 */

export const leadCookieName = (slug: string) => `fb_lead_${slug}`;

/** A year: having asked once is not something to forget by next week. */
const TTL_S = 365 * 24 * 3600;

export function leadCookie(slug: string) {
  return {
    name: leadCookieName(slug),
    value: "1",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: TTL_S,
  };
}

export const gateOf = (book: Book): LeadGate => ({
  ...DEFAULT_LEAD_GATE,
  ...(book.leadGate ?? {}),
});

/** Already given an address for this book? */
export async function hasGivenEmail(book: Book): Promise<boolean> {
  const jar = await cookies();
  return Boolean(jar.get(leadCookieName(book.slug)));
}

/**
 * Should the form replace the book entirely?
 *
 * Only for `before`. The `after` mode cannot be answered here: it depends on how
 * many pages this reader has turned, which the server does not know and should not
 * — counting page views server-side would mean a request per turn for a feature
 * that is a marketing ask.
 */
export async function shouldAskForEmail(book: Book): Promise<boolean> {
  if (gateOf(book).mode !== "before") return false;
  return !(await hasGivenEmail(book));
}

/**
 * Should the reader be interrupted partway through?
 *
 * Returned to the browser, which does the counting. The threshold is public — it is
 * in the manifest's sibling data either way — and there is nothing to protect: the
 * pages were always readable.
 */
export async function askAfterPages(book: Book): Promise<number | null> {
  const gate = gateOf(book);
  if (gate.mode !== "after") return null;
  if (await hasGivenEmail(book)) return null;
  return gate.afterPages ?? 3;
}
