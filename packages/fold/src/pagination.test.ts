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

describe("spreadAt — right to left", () => {
  /*
   * RTL is a mirror of the sides and nothing else. These tests exist because the previous
   * implementation of `theme.rtl` reached only the chrome — `dir="rtl"` and the arrow keys
   * — so an Arabic book laid its cover out on the same side an English one does and read
   * back to front. The fix is here, and the property worth pinning is that *only* the sides
   * move.
   */
  it("puts the same pages on screen as LTR, on opposite halves", () => {
    for (const leaf of [0, 1, 2, 7, 30]) {
      const ltr = spreadAt(leaf, true, false);
      const rtl = spreadAt(leaf, true, true);
      strictEqual(rtl.left, ltr.right, `leaf ${leaf}: left`);
      strictEqual(rtl.right, ltr.left, `leaf ${leaf}: right`);
    }
  });

  it("stands the cover on the left, where a right-bound book opens from", () => {
    // The mirror of LTR's `{ left: -1, right: 0 }`. A closed RTL book shows its cover on
    // the left half, and the reader drags that edge rightward to open it.
    const { left, right } = spreadAt(0, true, true);
    strictEqual(left, 0);
    strictEqual(right, -1);
  });

  it("keeps the lower-numbered page against the spine", () => {
    // Page 1 is read before page 2, and in an RTL book that means page 1 sits on the right,
    // next to the binding. Getting this backwards is the bug that reads as every spread
    // being in the wrong order while the page numbers still count up.
    const { left, right } = spreadAt(1, true, true);
    strictEqual(right, 1);
    strictEqual(left, 2);
  });

  it("changes nothing in single-page mode", () => {
    // One page at a time has no sides to mirror, and a book that switched its page order
    // when the window narrowed would be worse than one that never mirrored at all.
    for (const leaf of [0, 3, 12]) {
      const ltr = spreadAt(leaf, false, false);
      const rtl = spreadAt(leaf, false, true);
      strictEqual(rtl.left, ltr.left);
      strictEqual(rtl.right, ltr.right);
    }
  });

  it("leaves firstVisiblePage alone, because the page set is unchanged", () => {
    // The lowest-numbered visible page is the same in both directions — it just moves
    // across the gutter. So the counter needs no mirror, and giving it one would make an
    // RTL book count from the wrong page.
    for (const leaf of [0, 1, 5]) {
      const { left, right } = spreadAt(leaf, true, true);
      const lowest = Math.max(0, Math.min(...[left, right].filter((p) => p >= 0)));
      strictEqual(firstVisiblePage(leaf, true), lowest, `leaf ${leaf}`);
    }
  });
});
