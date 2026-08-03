import { randomBytes } from "node:crypto";

/**
 * Short, URL-safe, unambiguous ids. The slug is the product (SPEC.md §1.2), so
 * it goes in links, QR codes and OG cards — it needs to survive being read
 * aloud and retyped.
 *
 * Crockford-style alphabet: no i/l/1, no o/0, no u.
 */
const ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";

export function generateSlug(length = 8): string {
  // Rejection-sample so every symbol is equally likely; 256 % 30 !== 0, so
  // naive modulo would bias the first six letters.
  const limit = Math.floor(256 / ALPHABET.length) * ALPHABET.length;
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= limit) continue;
      out += ALPHABET[byte % ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

export function isValidSlug(slug: string): boolean {
  return slug.length >= 4 && slug.length <= 32 && /^[a-z0-9-]+$/.test(slug);
}
