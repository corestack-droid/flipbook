import assert from "node:assert/strict";
import test from "node:test";
import { hashPassword, readPassword, unlockToken, verifyPassword } from "./protect.js";

/**
 * The password on a protected book.
 *
 * The one place in this codebase where a mistake is not a bug but a disclosure, so
 * the properties are pinned rather than assumed: that a hash is salted, that a token
 * cannot be forged, and — the one that is easy to get wrong — that rotating the
 * password invalidates every unlock already handed out.
 */

test("a correct password verifies and a wrong one does not", () => {
  const stored = hashPassword("open-sesame");
  assert.equal(verifyPassword("open-sesame", stored), true);
  assert.equal(verifyPassword("open-sesamе", stored), false); // Cyrillic е
  assert.equal(verifyPassword("Open-Sesame", stored), false);
  assert.equal(verifyPassword("", stored), false);
  assert.equal(verifyPassword("open-sesame ", stored), false);
});

test("the same password hashes differently every time", () => {
  // Salted. Two books with the same password must not have the same hash, or the
  // hash column becomes a way to find them.
  const a = hashPassword("same");
  const b = hashPassword("same");
  assert.notEqual(a, b);
  assert.ok(verifyPassword("same", a));
  assert.ok(verifyPassword("same", b));
});

test("a hash carries its own parameters", () => {
  // So they can be raised later without invalidating everything already stored.
  const parts = hashPassword("x").split("$");
  assert.equal(parts[0], "scrypt");
  assert.equal(parts.length, 6);
  assert.ok(Number(parts[1]) >= 16384, "cost is at least 16k");
});

test("a malformed or tampered hash verifies nothing", () => {
  for (const stored of [
    "",
    "notascheme$1$2$3$a$b",
    "scrypt$16384$8$1$onlyfiveparts",
    "scrypt$notanumber$8$1$c2FsdA$aGFzaA",
    "$$$$$",
  ]) {
    assert.equal(verifyPassword("x", stored), false, JSON.stringify(stored));
  }
});

test("unicode passwords normalise, so the same keystrokes always work", () => {
  // "é" can be one code point or two. A reader typing it on a Mac and on Windows
  // should not get different answers.
  const composed = "café";
  const decomposed = "café";
  assert.notEqual(composed, decomposed);
  assert.equal(verifyPassword(decomposed, hashPassword(composed)), true);
});

test("a password must be long enough to be worth having", () => {
  assert.equal(readPassword("abc"), null);
  assert.equal(readPassword("   a   "), null);
  assert.equal(readPassword("abcd"), "abcd");
  assert.equal(readPassword("  spaced  "), "spaced");
  assert.equal(readPassword("x".repeat(200)), null);
  assert.equal(readPassword(null), null);
  assert.equal(readPassword(12345678), null);
});

test("an unlock token is tied to the book and to the hash", () => {
  const hash = hashPassword("shared");
  const token = unlockToken("book-one", hash);

  // Same inputs, same token — otherwise a reader would be asked again on every page.
  assert.equal(unlockToken("book-one", hash), token);
  // A token from one book must not open another.
  assert.notEqual(unlockToken("book-two", hash), token);
});

test("changing the password invalidates tokens already issued", () => {
  // This is the property the whole design turns on: the token is an HMAC keyed by
  // the hash, so there is no revocation list to maintain and no way for an old
  // unlock to survive a password change.
  const before = hashPassword("first");
  const issued = unlockToken("b", before);
  const after = hashPassword("second");
  assert.notEqual(unlockToken("b", after), issued);

  // And even re-setting the *same* password invalidates them, because the salt is
  // new. That is the safe direction to be wrong in.
  const again = hashPassword("first");
  assert.notEqual(unlockToken("b", again), issued);
});

test("a token is opaque and URL-safe", () => {
  const token = unlockToken("b", hashPassword("x"));
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.ok(token.length >= 40, "a full SHA-256 worth of entropy");
});
