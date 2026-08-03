import type { Book } from "@flipbook/db";
import { currentUser } from "@/lib/auth";

/**
 * Who may change a book.
 *
 * The rule follows the funnel (SPEC.md §1.1) rather than being uniform:
 *
 * - **Unclaimed** — the slug is the credential. Somebody who has just uploaded a
 *   book has nothing else, and demanding an account to pick a palette would
 *   break the whole anonymous-first promise.
 * - **Claimed** — the owner, and nobody else. Once a book belongs to an account,
 *   holding the link must not be enough to re-theme it, or to switch off its
 *   download and print controls.
 *
 * Reading is never gated here. A share link keeps working for everyone, which is
 * the promise the claim screen makes explicitly.
 */
export async function canEdit(book: Book): Promise<boolean> {
  if (!book.ownerId) return true;
  const user = await currentUser();
  return user?.id === book.ownerId;
}

/**
 * Who may see a book's reader analytics.
 *
 * Same rule as editing. Page-by-page reader counts are the owner's business, and
 * on a claimed book a share link should not reveal how many people opened it or
 * where they came from.
 */
export const canViewAnalytics = canEdit;
