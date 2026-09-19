import { and, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Storage } from "@flipbook/core";
import { attempts, books, sessions, loginTokens, type Database } from "@flipbook/db";
import { eq } from "drizzle-orm";

/**
 * Delete what has expired.
 *
 * `books.expiresAt` has been set on every anonymous upload since the first
 * commit and read by nothing, which made the seven-day TTL a promise the
 * product did not keep — the claim screen tells people that claiming makes a
 * book "stop expiring", so the copy was stating something untrue. It also meant
 * every abandoned upload kept its PDF, its rendered pages and its manifest for
 * ever.
 *
 * Storage first, then the row. The other order can leave an orphaned prefix
 * with nothing pointing at it, which nothing will ever find again; this order
 * can at worst leave a row whose assets are gone, which the next pass retries.
 */

/** Never delete more than this in one pass, so a backlog cannot stall the queue. */
const BATCH = 50;

export interface SweepResult {
  books: number;
  sessions: number;
  tokens: number;
  attempts: number;
}

export async function sweepExpired(
  db: Database,
  storage: Storage,
): Promise<SweepResult> {
  const now = sql`now()`;

  // Only unclaimed books. `ownerId IS NULL` is belt-and-braces: claiming already
  // clears `expiresAt`, so a claimed book should never match — but a bug that
  // deletes someone's catalogue is not one to leave a single condition away.
  const due = await db
    .select({ id: books.id, slug: books.slug })
    .from(books)
    .where(
      and(isNotNull(books.expiresAt), lt(books.expiresAt, now), isNull(books.ownerId)),
    )
    .limit(BATCH);

  let deleted = 0;
  for (const book of due) {
    try {
      await storage.delete(`books/${book.slug}/`);
      await db.delete(books).where(eq(books.id, book.id));
      deleted++;
    } catch (error) {
      // One bad prefix must not stop the rest of the pass.
      console.error(`sweep: ${book.slug} —`, error instanceof Error ? error.message : error);
    }
  }

  // Expired sessions and spent login links are pure cruft, and a login-token
  // table that only grows is also a rate-limit that slowly stops working.
  const goneSessions = await db.delete(sessions).where(lt(sessions.expiresAt, now)).returning();
  const goneTokens = await db
    .delete(loginTokens)
    .where(lt(loginTokens.expiresAt, now))
    .returning();

  /*
   * Failed attempts older than their window.
   *
   * The limiter prunes the key it just touched, which covers a client that keeps
   * trying; this covers the one that gives up. An hour rather than the minute the
   * window uses — the rows are tiny, and deleting them the instant they stop
   * counting turns every pass into a fight with the index for no benefit.
   */
  const goneAttempts = await db
    .delete(attempts)
    .where(lt(attempts.at, sql`now() - interval '1 hour'`))
    .returning();

  return {
    books: deleted,
    sessions: goneSessions.length,
    tokens: goneTokens.length,
    attempts: goneAttempts.length,
  };
}
