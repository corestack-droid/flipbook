import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { getDb, loginTokens, sessions, users, type User } from "@flipbook/db";
import { siteUrl } from "@flipbook/core/config";
import { loginEmail, send } from "@/lib/mail";

/**
 * Accounts, by email link only.
 *
 * No password column anywhere. A catalogue tool does not earn a reset flow, a
 * strength meter, or breach liability — so the only secret in the system is a
 * single-use link with a short life, and a session token that is opaque.
 *
 * What an account is *for* is narrow and worth stating, because it shapes
 * everything here: it decides who may **edit** a book. It does not decide who
 * may read one. Anyone holding a share link keeps reading after a claim.
 */

export const SESSION_COOKIE = "flipbook_session";
const LINK_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 30 * 86_400_000;
/**
 * How long a session token is allowed to stay the same.
 *
 * Rotation is what bounds the damage of a stolen cookie. Without it a 30-day token
 * is good for 30 days however it was obtained; with it, the copy somebody took stops
 * working the next time the real browser checks in — which, because the nav asks
 * "who am I?" on every page load, is within a day of them reading anything.
 *
 * Twelve hours rather than every request: rotating constantly turns any two
 * near-simultaneous requests into a race for the cookie, and buys nothing — the
 * window that matters is "did the victim use the app since", not "how many requests
 * ago".
 */
const ROTATE_AFTER_MS = 12 * 3_600_000;
/** Per email, per window — enough to retry, not enough to use as a mailer. */
const MAX_LINKS = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;

const token = () => randomBytes(32).toString("base64url");

export const normaliseEmail = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  // Deliberately loose. Address validation is the mail server's job; all this
  // needs to do is reject obvious nonsense and bound the length.
  return email.length >= 6 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ? email
    : null;
};

export interface LinkResult {
  /**
   * Present only outside production.
   *
   * There is no mail provider wired yet, so the link is logged and handed back
   * so the flow is usable in development. It must never cross the wire in
   * production — that would turn "enter any email" into "sign in as anyone".
   */
  devLink?: string;
}

/** Mint a login link, subject to a per-address rate limit. */
export async function requestLoginLink(email: string): Promise<LinkResult | null> {
  const db = await getDb();
  const since = new Date(Date.now() - RATE_WINDOW_MS).toISOString();

  const [recent] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(loginTokens)
    .where(
      and(eq(loginTokens.email, email), gt(loginTokens.createdAt, sql`${since}::timestamptz`)),
    );
  if ((recent?.count ?? 0) >= MAX_LINKS) return null;

  const value = token();
  await db.insert(loginTokens).values({
    token: value,
    email,
    expiresAt: new Date(Date.now() + LINK_TTL_MS),
  });

  const link = `${siteUrl()}/api/auth/callback?token=${value}`;
  const sent = await send(loginEmail(email, link, LINK_TTL_MS / 60_000));

  // Logged whether or not a provider took it: on a free tier the quota runs out
  // eventually, and a link in the server log beats a locked-out account.
  console.log("[auth] login link for %s → %s%s", email, link, sent ? " (emailed)" : "");

  // Never returned in production. Handing the link back to the caller there
  // would turn "enter any address" into "sign in as anyone".
  return process.env.NODE_ENV === "production" ? {} : { devLink: link };
}

export interface Consumed {
  user: User;
  sessionToken: string;
}

/**
 * Spend a login link and open a session.
 *
 * Single-use and atomic: the `used_at IS NULL` predicate is part of the UPDATE,
 * so two simultaneous requests with the same token cannot both win.
 */
export async function consumeLoginToken(value: unknown): Promise<Consumed | null> {
  if (typeof value !== "string" || value.length < 20 || value.length > 200) return null;

  const db = await getDb();
  const now = new Date().toISOString();
  const [claimed] = await db
    .update(loginTokens)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(loginTokens.token, value),
        isNull(loginTokens.usedAt),
        gt(loginTokens.expiresAt, sql`${now}::timestamptz`),
      ),
    )
    .returning();
  if (!claimed) return null;

  // Following a link for the first time is what creates the account.
  const [user] =
    (await db
      .insert(users)
      .values({ email: claimed.email })
      .onConflictDoUpdate({ target: users.email, set: { email: claimed.email } })
      .returning()) ?? [];
  if (!user) return null;

  const sessionToken = token();
  await db.insert(sessions).values({
    token: sessionToken,
    userId: user.id,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  });

  return { user, sessionToken };
}

/** The signed-in user, or null. Reads the cookie; never trusts a header. */
export async function currentUser(): Promise<User | null> {
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (!value) return null;

  const db = await getDb();
  const now = new Date().toISOString();
  const [row] = await db
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.token, value), gt(sessions.expiresAt, sql`${now}::timestamptz`)))
    .limit(1);
  return row?.user ?? null;
}

/**
 * Replace an old session token with a fresh one, if it is time.
 *
 * Must be called from somewhere cookies can be written — a route handler, not a
 * server component. `/api/auth/session` is where it runs, because the nav asks that
 * endpoint who the reader is on every page load, so an active session rotates
 * without anything extra having to be scheduled.
 *
 * The update is conditional on the old token, which is what makes it safe against
 * two requests arriving together: exactly one can match, and the other leaves the
 * cookie alone rather than issuing a second token that would overwrite the first.
 * The loser is not logged out — it already read the session it needed.
 *
 * @returns the new token to set as a cookie, or null if nothing changed.
 */
export async function rotateSession(): Promise<string | null> {
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (!value) return null;

  const db = await getDb();
  const stale = new Date(Date.now() - ROTATE_AFTER_MS).toISOString();
  const fresh = token();

  const [rotated] = await db
    .update(sessions)
    .set({
      token: fresh,
      rotatedAt: new Date(),
      // Slid at the same time, so somebody who uses this every week is never
      // logged out on the thirtieth day for no reason.
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    })
    .where(and(eq(sessions.token, value), lt(sessions.rotatedAt, sql`${stale}::timestamptz`)))
    .returning();

  return rotated ? fresh : null;
}

export async function signOut(): Promise<void> {
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (value) {
    const db = await getDb();
    await db.delete(sessions).where(eq(sessions.token, value));
  }
  jar.delete(SESSION_COOKIE);
}

/** Cookie options, in one place so no route can get them subtly wrong. */
export function sessionCookie(value: string) {
  return {
    name: SESSION_COOKIE,
    value,
    httpOnly: true,
    // `lax` rather than `strict`: the magic link is a top-level cross-site
    // navigation, and `strict` would drop the cookie on exactly that hop.
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  };
}
