import assert from "node:assert/strict";
import test from "node:test";
import { bounded, oneOf } from "./fields.js";

/**
 * The three-way rule every scalar theme field follows.
 *
 * A value sets it, `null` clears it, anything else leaves the stored value alone. Worth
 * pinning because the failure is silent in both directions — a field that clears when it
 * should not loses somebody's setting, and one that stores a coerced zero when it should
 * clear pins a book to a page nobody chose.
 */

test("a real value is taken and clamped", () => {
  assert.equal(bounded(0.2, { lo: 0.04, hi: 0.4 }, 0.14), 0.2);
  assert.equal(bounded(9, { lo: 0.04, hi: 0.4 }, 0.14), 0.4, "clamped to the ceiling");
  assert.equal(bounded(-3, { lo: 0.04, hi: 0.4 }, 0.14), 0.04, "clamped to the floor");
  // Numeric strings arrive from form inputs and are legitimate.
  assert.equal(bounded("12", { lo: 1, hi: 100, whole: true }, 3), 12);
  assert.equal(bounded("12.7", { lo: 1, hi: 100, whole: true }, 3), 12, "truncated");
});

test("null clears, and does not become a coerced zero", () => {
  /*
   * The regression this exists for. `Number(null)` is `0` and `Number.isFinite(0)` is true,
   * so the first version of these fields read a clear as a valid zero and stored the clamped
   * floor — `loadPage: 1` for a book meant to open on its cover, `logoWidth: 0.04` for a
   * cleared width. Both are indistinguishable from a deliberate setting once written.
   */
  assert.equal(bounded(null, { lo: 1, hi: 100, whole: true }, 7), undefined);
  assert.equal(bounded(null, { lo: 0.04, hi: 0.4 }, 0.2), undefined);
});

test("an empty string leaves the stored value alone", () => {
  // What an emptied form input posts. Not a clear — the editor sends `null` for that — and
  // certainly not a zero.
  assert.equal(bounded("", { lo: 1, hi: 100, whole: true }, 7), 7);
  assert.equal(bounded("   ", { lo: 1, hi: 100, whole: true }, 7), 7);
});

test("anything unparseable leaves the stored value alone", () => {
  for (const junk of ["abc", {}, [], true, undefined, Number.NaN, Infinity]) {
    assert.equal(
      bounded(junk, { lo: 1, hi: 100, whole: true }, 7),
      7,
      `${JSON.stringify(junk) ?? String(junk)} should change nothing`,
    );
  }
});

test("a zero that was actually asked for is still honoured", () => {
  // The fix must not overcorrect: a real 0 inside the range is a value like any other.
  assert.equal(bounded(0, { lo: 0, hi: 10 }, 5), 0);
  assert.equal(bounded("0", { lo: 0, hi: 10 }, 5), 0);
});

test("oneOf keeps the stored value rather than falling back to a default", () => {
  const places = ["bottom", "top", "left", "right"] as const;
  assert.equal(oneOf("left", places, "bottom"), "left");
  // A typo must not move somebody's toolbar to a default they never picked.
  assert.equal(oneOf("lft", places, "left"), "left");
  assert.equal(oneOf(null, places, "left"), "left");
  assert.equal(oneOf(7, places, "left"), "left");
  assert.equal(oneOf("left", places, undefined), "left");
});
