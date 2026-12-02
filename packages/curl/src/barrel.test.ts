import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { MESH_COLS } from "./mesh.js";
import { barrelResolved } from "./renderer.js";

/**
 * How well the mesh can draw a barrel — the CPU twin of `resolved` in the leaf shader, which fades
 * an unresolved barrel's shading to flat paper; this one fades the cast shadow with it. Both ends of
 * every soft turn pass through it: in a turn's last few per cent the crease sits at the spine with a
 * radius of a couple of design pixels, one triangle spans the whole barrel, and its shading and
 * contact shadow drew a dark line down the middle of the book until the commit removed it.
 */
const SIZE = { w: 640, h: 900 };
const CELL = SIZE.w / MESH_COLS;

describe("barrelResolved", () => {
  it("is nothing while the barrel's half-circumference is under one grid cell", () => {
    strictEqual(barrelResolved(0, SIZE), 0);
    strictEqual(barrelResolved((0.99 * CELL) / Math.PI, SIZE), 0);
  });

  it("is everything once it spans two cells", () => {
    strictEqual(barrelResolved((2 * CELL) / Math.PI, SIZE), 1);
    strictEqual(barrelResolved(80, SIZE), 1);
  });

  it("rises smoothly and only upward in between", () => {
    let last = 0;
    for (let i = 0; i <= 20; i++) {
      const r = ((1 + i / 20) * CELL) / Math.PI;
      const v = barrelResolved(r, SIZE);
      ok(v >= last, `not monotone at πR = ${(1 + i / 20).toFixed(2)} cells`);
      last = v;
    }
    ok(Math.abs(barrelResolved((1.5 * CELL) / Math.PI, SIZE) - 0.5) < 1e-9, "half way at one and a half cells");
  });
});
