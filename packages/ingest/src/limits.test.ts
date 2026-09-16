import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PAGES, MAX_SHEETS } from "./renderer.js";
import { planPages, type Size } from "./plan.js";

/**
 * The ceiling that stops one document spending the worker.
 *
 * `MAX_UPLOAD_BYTES` is the only other gate an upload passes, and bytes are a poor proxy
 * for cost — verified rather than asserted: a synthetic 1,600-page fixture is **733 KB**,
 * 0.6% of the 128 MB limit, and would have rendered 1,600 pages at up to
 * `MAX_MASTER_PIXELS` each. These pin the relationships the guard depends on, so the
 * constants cannot drift apart without a test going red.
 */

const many = (n: number, size: Size) => Array.from({ length: n }, () => size);
const LEAF: Size = { width: 612, height: 792 };
const SPREAD: Size = { width: 1224, height: 792 };

test("the sheet ceiling is not above the page ceiling", () => {
  /*
   * Sheets are checked first, before `measure()` walks every page. If the sheet ceiling
   * were the looser of the two, a document could pass it and then be refused after the
   * expensive part — which is the work the early check exists to avoid.
   */
  assert.ok(
    MAX_SHEETS <= MAX_PAGES,
    `sheets (${MAX_SHEETS}) must not be checked more loosely than pages (${MAX_PAGES})`,
  );
});

test("the page ceiling is reachable by a document that passes the sheet ceiling", () => {
  /*
   * The case the second check exists for: spread splitting sits between them, so a print
   * export at the sheet limit becomes roughly twice as many book pages. A ceiling only on
   * sheets would let a document through at double its declared cost.
   */
  const sheets = MAX_SHEETS;
  const plan = planPages([LEAF, ...many(sheets - 1, SPREAD)]);
  assert.equal(plan.split, true, "a one-leaf cover with spread interiors should be cut");
  assert.ok(
    plan.slots.length > MAX_PAGES,
    `${sheets} sheets became ${plan.slots.length} pages, which must exceed MAX_PAGES (${MAX_PAGES}) ` +
      "or the post-split check can never fire",
  );
});

test("an ordinary document is nowhere near the ceiling", () => {
  // A guard that refuses real work is worse than none. The longest fixture this repo
  // carries is 60 pages; a long catalogue is a few hundred.
  for (const pages of [1, 60, 300, 800]) {
    assert.ok(pages < MAX_PAGES, `${pages} pages must be accepted`);
  }
});

test("the ceiling is a number someone chose, not an accident", () => {
  // Pins the order of magnitude. Raising it is a decision about how long one document may
  // hold the only worker, and should be a visible edit rather than a drifting default.
  assert.equal(MAX_PAGES, 1500);
});
