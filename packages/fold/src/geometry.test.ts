import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arcY,
  bind,
  cornerX,
  creaseOk,
  foldGeom,
  originFor,
  progressFrom,
  spineFor,
  type Direction,
  type PageSize,
  type Point,
} from "./geometry.js";

const SIZE: PageSize = { w: 560, h: 700 };

/** Apply an `[a,b,c,d,e,f]` matrix to a point. */
function applyMatrix(m: readonly number[], p: Point): Point {
  const [a, b, c, d, e, f] = m;
  return { x: a * p.x + c * p.y + e, y: b * p.x + d * p.y + f };
}

function parseCssMatrix(matrix: string): number[] {
  return matrix.slice("matrix(".length, -1).split(",").map(Number);
}

/** Shoelace area of a simple polygon. */
function area(polygon: Point[]): number {
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

const close = (actual: number, expected: number, tolerance = 1e-6) =>
  ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${actual} to be within ${tolerance} of ${expected}`,
  );

describe("foldGeom", () => {
  it("reflects the home corner exactly onto the pointer", () => {
    // This is the defining property of the fold: O lands on P. If this holds,
    // the crease is the perpendicular bisector by construction.
    const cases: [Point, Point][] = [
      [{ x: 560, y: 700 }, { x: 120, y: 400 }],
      [{ x: 560, y: 0 }, { x: 0, y: 250 }],
      [{ x: 0, y: 700 }, { x: 430, y: 90 }],
      [{ x: 560, y: 700 }, { x: -300, y: 700 }],
    ];

    for (const [origin, pointer] of cases) {
      const { reflection } = foldGeom(origin, pointer, SIZE);
      const mapped = applyMatrix(reflection, origin);
      close(mapped.x, pointer.x, 1e-9);
      close(mapped.y, pointer.y, 1e-9);
    }
  });

  it("keeps the rounded CSS matrix within a sub-pixel of exact", () => {
    // The style string trades precision for compactness; hold that trade to
    // well under one device pixel so it can never become visible.
    for (const [origin, pointer] of [
      [{ x: 560, y: 700 }, { x: 120, y: 400 }],
      [{ x: 0, y: 700 }, { x: 430, y: 90 }],
    ] as [Point, Point][]) {
      const g = foldGeom(origin, pointer, SIZE);
      const mapped = applyMatrix(parseCssMatrix(g.matrix), origin);
      close(mapped.x, pointer.x, 0.01);
      close(mapped.y, pointer.y, 0.01);
    }
  });

  it("partitions the page: flap area + base area = page area", () => {
    const total = SIZE.w * SIZE.h;
    for (const pointer of [
      { x: 100, y: 300 },
      { x: -200, y: 700 },
      { x: 300, y: 50 },
      { x: 0, y: 0 },
    ]) {
      const g = foldGeom({ x: 560, y: 700 }, pointer, SIZE);
      close(area(g.flapPolygon) + area(g.basePolygon), total, 1e-3);
    }
  });

  it("creases vertically down the middle when a corner is pulled straight across", () => {
    // O=(W,H) → P=(0,H): the crease must be the vertical line x = W/2.
    const g = foldGeom({ x: 560, y: 700 }, { x: 0, y: 700 }, SIZE);
    for (const p of g.flapPolygon) ok(p.x >= 280 - 1e-6, `flap point ${p.x} < 280`);
    for (const p of g.basePolygon) ok(p.x <= 280 + 1e-6, `base point ${p.x} > 280`);
    close(area(g.flapPolygon), (SIZE.w / 2) * SIZE.h, 1e-3);
  });

  it("survives a degenerate zero-length drag", () => {
    const g = foldGeom({ x: 560, y: 700 }, { x: 560, y: 700 }, SIZE);
    ok(g.flapClip.startsWith("polygon("));
    ok(Number.isFinite(g.angle));
    close(area(g.flapPolygon) + area(g.basePolygon), SIZE.w * SIZE.h, 1e-3);
  });
});

describe("creaseOk — the sheet is bound at the spine", () => {
  const forward: Direction = 1;
  const origin = originFor(forward, SIZE.h, SIZE);
  const spine = spineFor(forward, SIZE);

  it("rejects a fold that would lift the binding", () => {
    // Pulling the bottom corner straight up would tear the sheet off its spine.
    strictEqual(creaseOk(origin, { x: 560, y: 0 }, SIZE, spine), false);
  });

  it("accepts a fold straight across the page", () => {
    strictEqual(creaseOk(origin, { x: 0, y: 700 }, SIZE, spine), true);
  });

  it("puts the fully-turned state exactly on the constraint boundary", () => {
    // p = 1 is the furthest a bound sheet can go: any further and the crease
    // crosses the spine.
    const p = 1;
    const pointer = { x: cornerX(p, forward, SIZE), y: arcY(p, SIZE.h) };
    strictEqual(creaseOk(origin, pointer, SIZE, spine), true);

    const beyond = { x: pointer.x - 40, y: pointer.y };
    strictEqual(creaseOk(origin, beyond, SIZE, spine), false);
  });
});

describe("bind", () => {
  const forward: Direction = 1;

  it("returns the pointer untouched when the fold is already possible", () => {
    const pointer = { x: 100, y: 700 };
    deepStrictEqual(bind(pointer, SIZE.h, forward, SIZE), pointer);
  });

  it("always yields a feasible fold, whatever the pointer asks for", () => {
    const spine = spineFor(forward, SIZE);
    const origin = originFor(forward, SIZE.h, SIZE);

    for (let x = -800; x <= 800; x += 37) {
      for (let y = -400; y <= 1100; y += 53) {
        const bound = bind({ x, y }, SIZE.h, forward, SIZE);
        ok(
          creaseOk(origin, bound, SIZE, spine),
          `bind produced an infeasible fold for (${x}, ${y})`,
        );
      }
    }
  });

  it("folds nothing when a bottom corner is pulled straight up", () => {
    const bound = bind({ x: 560, y: 0 }, SIZE.h, forward, SIZE);
    const p = progressFrom(bound.x, forward, SIZE);
    ok(p < 0.02, `expected no meaningful fold, got progress ${p}`);
  });

  it("folds roughly 70% when a bottom corner is pulled to the opposite top corner", () => {
    // Stated behaviour from the design handoff; worth pinning so a refactor
    // cannot quietly change how the constraint feels.
    const bound = bind({ x: 0, y: 0 }, SIZE.h, forward, SIZE);
    const t = Math.hypot(560 - bound.x, 700 - bound.y) / Math.hypot(560, 700);
    ok(t > 0.6 && t < 0.8, `expected ~70% travel, got ${(t * 100).toFixed(1)}%`);
  });

  it("constrains backward turns against the opposite spine", () => {
    const backward: Direction = -1;
    const origin = originFor(backward, SIZE.h, SIZE);
    const spine = spineFor(backward, SIZE);
    strictEqual(origin.x, 0);
    strictEqual(spine, SIZE.w);

    for (let x = -400; x <= 1400; x += 61) {
      const bound = bind({ x, y: 300 }, SIZE.h, backward, SIZE);
      ok(creaseOk(origin, bound, SIZE, spine), `infeasible backward fold at ${x}`);
    }
  });
});

describe("progress mapping", () => {
  it("round-trips through cornerX for both directions", () => {
    for (const dir of [1, -1] as Direction[]) {
      for (const p of [0, 0.25, 0.5, 0.75, 1]) {
        close(progressFrom(cornerX(p, dir, SIZE), dir, SIZE), p, 1e-9);
      }
    }
  });

  it("runs a forward turn from W to -W", () => {
    strictEqual(cornerX(0, 1, SIZE), 560);
    strictEqual(cornerX(1, 1, SIZE), -560);
  });

  it("arcs the corner away from the page and back", () => {
    // A real page corner lifts as it travels rather than sliding flat.
    strictEqual(arcY(0, SIZE.h), SIZE.h);
    close(arcY(1, SIZE.h), SIZE.h, 1e-9);
    ok(arcY(0.5, SIZE.h) < SIZE.h, "bottom corner should lift upward");
    ok(arcY(0.5, 0) > 0, "top corner should lift downward");
  });
});
