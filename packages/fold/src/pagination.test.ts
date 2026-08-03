import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  firstVisiblePage,
  leafForPage,
  maxLeaf,
  spreadAt,
} from "./pagination.js";

describe("maxLeaf", () => {
  it("never lands on a spread with no real page", () => {
    // The regression this pins: ceil(n/2) let leaf reach 8 on a 15-page book,
    // whose pages would be 15 and 16 — neither exists. The viewer displayed
    // "16 / 15" and left the fold stranded mid-turn.
    for (let pages = 1; pages <= 60; pages++) {
      for (const spread of [true, false]) {
        for (let leaf = 0; leaf <= maxLeaf(pages, spread); leaf++) {
          const { left, right } = spreadAt(leaf, spread);
          const real = [left, right].filter((i) => i >= 0 && i < pages);
          ok(
            real.length > 0,
            `${pages}pp spread=${spread}: leaf ${leaf} shows ${left}/${right}, neither real`,
          );
        }
      }
    }
  });

  it("stops before a leaf that would show nothing", () => {
    for (let pages = 1; pages <= 60; pages++) {
      for (const spread of [true, false]) {
        const { left, right } = spreadAt(maxLeaf(pages, spread) + 1, spread);
        const real = [left, right].filter((i) => i >= 0 && i < pages);
        strictEqual(
          real.length,
          0,
          `${pages}pp spread=${spread}: leaf past the end still shows ${left}/${right}`,
        );
      }
    }
  });

  it("still reaches the final page", () => {
    for (let pages = 1; pages <= 60; pages++) {
      for (const spread of [true, false]) {
        const last = maxLeaf(pages, spread);
        const { left, right } = spreadAt(last, spread);
        ok(
          right === pages - 1 || left === pages - 1,
          `${pages}pp spread=${spread}: last page unreachable (got ${left}/${right})`,
        );
      }
    }
  });

  it("maps a 15-page book to 7 turns in spread mode", () => {
    strictEqual(maxLeaf(15, true), 7);
    strictEqual(maxLeaf(15, false), 14);
  });

  it("handles a single-page document", () => {
    strictEqual(maxLeaf(1, true), 0);
    strictEqual(maxLeaf(1, false), 0);
  });
});

describe("leafForPage", () => {
  it("round-trips: jumping to a page shows that page", () => {
    for (const pages of [1, 2, 7, 15, 40]) {
      for (const spread of [true, false]) {
        for (let page = 0; page < pages; page++) {
          const leaf = leafForPage(page, pages, spread);
          const { left, right } = spreadAt(leaf, spread);
          ok(
            left === page || right === page,
            `${pages}pp spread=${spread}: page ${page} → leaf ${leaf} shows ${left}/${right}`,
          );
        }
      }
    }
  });

  it("clamps out-of-range requests", () => {
    strictEqual(leafForPage(-5, 15, true), 0);
    strictEqual(leafForPage(999, 15, true), 7);
  });
});

describe("firstVisiblePage", () => {
  it("opens on the cover, alone", () => {
    strictEqual(firstVisiblePage(0, true), 0);
    const { left, right } = spreadAt(0, true);
    strictEqual(left, -1, "cover has nothing to its left");
    strictEqual(right, 0);
  });

  it("counts from the left page of each spread", () => {
    strictEqual(firstVisiblePage(1, true), 1);
    strictEqual(firstVisiblePage(7, true), 13);
    strictEqual(firstVisiblePage(9, false), 9);
  });
});
