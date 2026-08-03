import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import type { Book } from "@flipbook/db";

/**
 * Password-protected books.
 *
 * Two things make this real rather than decorative, and both are worth stating
 * because the obvious implementation gets them wrong.
 *
 * **The assets are gated too.** A password on the HTML page is theatre if the
 * page images sit on a public bucket — anyone with the manifest URL reads the
 * document. So a protected book's manifest is served rewritten, with every image
 * URL pointing at a proxy that checks the same cookie. That costs a hop per
 * image and is only paid by books that asked for it.
 *
 * **The unlock token is keyed by the password hash.** There is no global signing
 * secret to provision or rotate, and changing or clearing the password
 * invalidates every outstanding unlock for free — which is what someone
 * expects when they change a password.
 *
 * What this is not: it is one shared password, not accounts. Anyone who has it
 * can pass it on, and there is no way to tell who read what. That is the same
 * bargain as a door code, and it is the right shape for a catalogue.
 */

/** scrypt parameters. Deliberately slower than a login check needs to be. */
const N = 16_384;
const R = 8;
const P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;

/** How long an unlock lasts. Long enough to read; short enough to expire. */
export const UNLOCK_TTL_S = 12 * 3600;

/** A stored hash carries its own parameters, so they can change later. */
export function hashPassword(plain: string): string {
  const salt = randomBytes(SALT_LEN);
  const key = scryptSync(plain.normalize("NFKC"), salt, KEY_LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export function verifyPassword(plain: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;

  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  let actual: Buffer;
  try {
    actual = scryptSync(plain.normalize("NFKC"), salt, expected.length, { N: n, r, p });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * A password is only worth having if it is not trivially guessable, but this is a
 * door code and not a bank. Length is the one rule worth enforcing.
 */
export function readPassword(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const password = value.trim();
  return password.length >= 4 && password.length <= 128 ? password : null;
}

/**
 * The cookie is per book, so unlocking one does not unlock another — and a
 * reader with two protected links keeps both open at once.
 */
export const unlockCookieName = (slug: string) => `fb_unlock_${slug}`;

/**
 * Proof of unlock, keyed by the hash it was issued against.
 *
 * The hash never leaves the server, so the token cannot be forged; and because
 * the hash *is* the key, rotating the password invalidates every token that was
 * ever issued without keeping a revocation list.
 */
export function unlockToken(slug: string, passwordHash: string): string {
  return createHmac("sha256", passwordHash).update(`unlock:${slug}`).digest("base64url");
}

export function unlockCookie(slug: string, passwordHash: string) {
  return {
    name: unlockCookieName(slug),
    value: unlockToken(slug, passwordHash),
    httpOnly: true,
    // `lax`, matching the session cookie: a protected link is often opened from
    // a mail client or a chat app, which is a top-level cross-site navigation.
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: UNLOCK_TTL_S,
  };
}

export const isProtected = (book: Book): boolean => Boolean(book.passwordHash);

/**
 * A brake on guessing, keyed per client.
 *
 * Per client, not per book, and that distinction is the whole point. A per-book
 * counter is a denial of service handed to anybody: eight wrong guesses and every
 * legitimate reader is locked out of a document they have the password for. Caught
 * by testing it — a correct password came back 429 because of an earlier run's
 * failures.
 *
 * In process rather than in Postgres, so it is per instance. That is a real
 * limitation and it is not the only brake: scrypt at these parameters costs ~50ms
 * of CPU per attempt, which is what makes a dictionary attack expensive no matter
 * how the requests are spread. This stops the casual attempt, which is what a
 * shared door code warrants — and it does not warrant a table and a migration.
 */
const ATTEMPTS = new Map<string, number[]>();
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 60_000;

/**
 * Best-effort client identity.
 *
 * Spoofable, and treated as such: this bounds accidental and casual retries. The
 * cost of a guess is what bounds a determined one.
 */
export function clientKey(request: Request, slug: string): string {
  const forwarded = request.headers.get("x-forwarded-for") ?? "";
  const ip =
    forwarded.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown";
  return `${slug}:${ip}`;
}

export function tooManyAttempts(key: string): boolean {
  const now = Date.now();
  const recent = (ATTEMPTS.get(key) ?? []).filter((at) => now - at < ATTEMPT_WINDOW_MS);
  ATTEMPTS.set(key, recent);
  // Bound the map so a spray of slugs or forged client ids cannot grow it forever.
  if (ATTEMPTS.size > 20_000) ATTEMPTS.clear();
  return recent.length >= MAX_ATTEMPTS;
}

export function recordAttempt(key: string): void {
  const list = ATTEMPTS.get(key) ?? [];
  list.push(Date.now());
  ATTEMPTS.set(key, list);
}

/** A correct password clears the slate, so one typo does not cost a reader. */
export function clearAttempts(key: string): void {
  ATTEMPTS.delete(key);
}

/** Has this browser already entered the password for this book? */
export async function isUnlocked(book: Book): Promise<boolean> {
  if (!book.passwordHash) return true;

  const jar = await cookies();
  const presented = jar.get(unlockCookieName(book.slug))?.value;
  if (!presented) return false;

  const expected = unlockToken(book.slug, book.passwordHash);
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
