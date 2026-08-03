import { test } from "node:test";
import assert from "node:assert/strict";
import { halfBounds, planPages, type Size } from "./plan.js";

const many = (n: number, size: Size) => Array.from({ length: n }, () => size);

test("a print export with a single-leaf cover is cut into leaves", () => {
  // The real shape that prompted this: one 696x763 cover, then 1377x766 spreads.
  const plan = planPages([{ width: 696, height: 763 }, ...many(19, { width: 1377, height: 766 })]);
  assert.equal(plan.split, true);
  // 1 cover + 19 spreads cut in two.
  assert.equal(plan.slots.length, 1 + 19 * 2);
  assert.deepEqual(plan.slots[0], { pdf: 0, half: null });
  assert.deepEqual(plan.slots[1], { pdf: 1, half: "left" });
  assert.deepEqual(plan.slots[2], { pdf: 1, half: "right" });
});

test("a landscape slide deck is left completely alone", () => {
  // 16:9 is 1.78 — the same ratio as a spread of two 0.89 leaves. Every page being
  // that shape is what says "this is a landscape document", not a print export.
  const plan = planPages(many(12, { width: 1920, height: 1080 }));
  assert.equal(plan.split, false);
  assert.equal(plan.slots.length, 12);
  assert.ok(plan.slots.every((s) => s.half === null));
});

test("an ordinary portrait document is left alone", () => {
  const plan = planPages(many(8, { width: 595, height: 842 }));
  assert.equal(plan.split, false);
  assert.equal(plan.slots.length, 8);
});

test("A4 spreads with an A4 cover are cut", () => {
  const plan = planPages([
    { width: 595, height: 842 },
    ...many(5, { width: 1190, height: 842 }),
  ]);
  assert.equal(plan.split, true);
  assert.equal(plan.slots.length, 11);
});

test("a wide page that is not twice a leaf is not cut", () => {
  // Portrait pages plus one fold-out insert. Wide by any measure, but it is not two of
  // the other pages, so cutting it would invent a gutter that is not there.
  const plan = planPages([...many(6, { width: 595, height: 842 }), { width: 1400, height: 842 }]);
  assert.equal(plan.split, false);
});

test("a mismatched height stops it, even at double the width", () => {
  const plan = planPages([
    { width: 595, height: 842 },
    ...many(4, { width: 1190, height: 600 }),
  ]);
  assert.equal(plan.split, false);
});

test("links and the outline can be remapped through `from`", () => {
  const plan = planPages([{ width: 696, height: 763 }, ...many(3, { width: 1377, height: 766 })]);
  // PDF page 0 is slot 0; page 1 became slots 1 and 2; page 2 became 3 and 4.
  assert.deepEqual(plan.from, [0, 1, 3, 5]);
  // A jump lands on the left leaf, which is what "go to page 3" means to a reader.
  assert.equal(plan.slots[plan.from[2]].half, "left");
});

test("a single-page PDF is a single page", () => {
  const plan = planPages([{ width: 595, height: 842 }]);
  assert.equal(plan.slots.length, 1);
  assert.equal(plan.split, false);
});

test("an empty document plans nothing rather than throwing", () => {
  const plan = planPages([]);
  assert.deepEqual(plan.slots, []);
  assert.equal(plan.split, false);
});

test("a zero-height page does not divide by zero", () => {
  const plan = planPages([{ width: 500, height: 0 }]);
  assert.equal(plan.slots.length, 1);
});

test("halfBounds cuts the box down the middle", () => {
  assert.deepEqual(halfBounds([0, 0, 1000, 500], "left"), [0, 0, 500, 500]);
  assert.deepEqual(halfBounds([0, 0, 1000, 500], "right"), [500, 0, 1000, 500]);
  assert.deepEqual(halfBounds([0, 0, 1000, 500], null), [0, 0, 1000, 500]);
});

test("halfBounds respects a non-zero origin", () => {
  // MediaBoxes do not all start at the origin.
  assert.deepEqual(halfBounds([20, 10, 1020, 510], "left"), [20, 10, 520, 510]);
  assert.deepEqual(halfBounds([20, 10, 1020, 510], "right"), [520, 10, 1020, 510]);
});
