import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arcY,
  bind,
  cornerX,
  crease,
  foldGeom,
  originFor,
  progressFrom,
  spineFor,
  type Crease,
  type Direction,
  type Matrix2D,
  type PageSize,
  type Point,
} from "@flipbook/fold";
import {
  CAMERA_Z,
  compensate,
  depthRange,
  hinge,
  HINGE_LIFT,
  project,
  radius,
  wrap,
  type Vec3,
  type WrapPoint,
} from "./wrap.js";

const close = (actual: number, expected: number, tolerance = 1e-9, what = "") =>
  ok(
    Math.abs(actual - expected) <= tolerance,
    `${what}expected ${actual} to be within ${tolerance} of ${expected}`,
  );

function applyMatrix(m: Matrix2D, p: Point): Point {
  const [a, b, c, d, e, f] = m;
  return { x: a * p.x + c * p.y + e, y: b * p.x + d * p.y + f };
}

/**
 * Deterministic pseudo-random, so a property test that fails fails again.
 *
 * A property test seeded off the clock is a test that reports a bug once and
 * then declines to reproduce it.
 */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Random folds: a page shape, a home corner, and somewhere to drag it. */
function* folds(seed: number, count: number) {
  const next = random(seed);
  for (let i = 0; i < count; i++) {
    const size: PageSize = {
      w: 200 + next() * 700,
      h: 200 + next() * 1000,
    };
    const dir: Direction = next() < 0.5 ? 1 : -1;
    const cornerY = next() < 0.5 ? 0 : size.h;
    const origin = originFor(dir, cornerY, size);
    // Deliberately unbound and deliberately off the page: the identity below is
    // pure geometry and must not depend on the fold being one a binding allows.
    const pointer: Point = {
      x: -size.w + next() * 3 * size.w,
      y: -0.3 * size.h + next() * 1.6 * size.h,
    };
    yield { size, origin, pointer, dir, cornerY };
  }
}

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const dist = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

describe("wrap — the radius-zero identity", () => {
  /*
   * This is the most valuable test in the package, and it is worth being explicit
   * about why.
   *
   * The 2D fold that ships reflects the flap across the crease. The 3D curl wraps
   * it around a cylinder lying on the crease. Set the cylinder's radius to zero
   * and the second is the first — not approximately, not visually, but as the same
   * expression. Holding that here means:
   *
   *   - the new geometry is a strict generalisation of the shipped geometry, so
   *     nothing about how a fold reads has been quietly redesigned;
   *   - `R(0) = R(1) = 0` makes the first and last frame of a turn identical to
   *     what the DOM draws, which is what lets the canvas appear and disappear
   *     without a flash;
   *   - and the flat renderer stays a legitimate fallback rather than a second,
   *     drifting implementation of the same idea.
   */
  it("reduces to foldGeom's reflection across the whole flap", () => {
    for (const { size, origin, pointer } of folds(0x5eed, 400)) {
      const { reflection } = foldGeom(origin, pointer, size);
      const line = crease(origin, pointer);

      for (let i = 0; i <= 6; i++) {
        for (let j = 0; j <= 6; j++) {
          const point = { x: (size.w * i) / 6, y: (size.h * j) / 6 };
          const w = wrap(point, line, 0);
          if (w.s <= 0) continue;

          const mirrored = applyMatrix(reflection, point);
          close(w.pos.x, mirrored.x, 1e-9, "x: ");
          close(w.pos.y, mirrored.y, 1e-9, "y: ");
          close(w.pos.z, 0, 0, "z: ");
        }
      }
    }
  });

  it("leaves the base exactly untouched, at every radius", () => {
    // Not "within a tolerance". The flat page underneath is
    // still the DOM's, and the mesh has to agree with it to the bit.
    for (const { size, origin, pointer } of folds(0xba5e, 120)) {
      const line = crease(origin, pointer);
      for (const r of [0, 1, 12, 47.6, 200]) {
        for (let i = 0; i <= 4; i++) {
          for (let j = 0; j <= 4; j++) {
            const point = { x: (size.w * i) / 4, y: (size.h * j) / 4 };
            const w = wrap(point, line, r);
            if (w.s > 0) continue;
            strictEqual(w.pos.x, point.x);
            strictEqual(w.pos.y, point.y);
            strictEqual(w.pos.z, 0);
            strictEqual(w.normal.z, 1);
          }
        }
      }
    }
  });

  it("puts the home corner exactly on the pointer at radius zero", () => {
    // The defining property of the flat fold: O lands on P. It survives here
    // because the curl is the same map when the barrel has no thickness.
    for (const { size, origin, pointer } of folds(0xc0de, 60)) {
      const w = wrap(origin, crease(origin, pointer), 0);
      close(w.pos.x, pointer.x, 1e-9);
      close(w.pos.y, pointer.y, 1e-9);
    }
  });
});

describe("wrap — arc length along the normal is conserved", () => {
  /*
   * Replaces the area-partition invariant that `geometry.test.ts` used to hold.
   *
   * A cylinder's arc is longer than its chord, so a curled sheet covers less of
   * the page than a flat one and area is no longer preserved. What a sheet of
   * paper *does* preserve is its own length: it bends without stretching. Walk
   * from the crease outward along `n` across the deformed surface and the distance
   * travelled must be the distance you walked on the flat page, for every radius
   * and through both branch changes.
   *
   * This is the invariant that catches a wrong deformation. A sheet that stretches
   * looks like rubber, and it is the failure that a screenshot will not show you.
   */
  it("holds for every radius, across both seams", () => {
    const STEPS = 20000;

    for (const { size, origin, pointer } of folds(0xa2c1, 25)) {
      const line = crease(origin, pointer);
      const { nx, ny } = line;

      // Somewhere on the crease, to walk outward from.
      const seed = { x: size.w / 2, y: size.h / 2 };
      const offset = seed.x * nx + seed.y * ny - line.d;
      const base = { x: seed.x - nx * offset, y: seed.y - ny * offset };

      for (const r of [0, 1, 8, 47.6, 120]) {
        // Long enough to cross the half turn for the small radii and not for the
        // large, so both the barrel-only and barrel-then-flat cases are covered.
        const length = 260;
        let travelled = 0;
        let previous = wrap(base, line, r).pos;

        for (let i = 1; i <= STEPS; i++) {
          const s = (length * i) / STEPS;
          const here = wrap({ x: base.x + nx * s, y: base.y + ny * s }, line, r).pos;
          travelled += dist(previous, here);
          previous = here;
        }

        close(travelled, length, 1e-4, `r=${r}: `);
      }
    }
  });
});

describe("wrap — the barrel", () => {
  const SIZE: PageSize = { w: 560, h: 700 };
  const ORIGIN: Point = { x: 560, y: 700 };
  const POINTER: Point = { x: 120, y: 400 };
  const LINE = crease(ORIGIN, POINTER);
  const R = 40;

  /** The point at signed distance `s` from the crease, along `n`. */
  function at(s: number): WrapPoint {
    const seed = { x: SIZE.w / 2, y: SIZE.h / 2 };
    const offset = seed.x * LINE.nx + seed.y * LINE.ny - LINE.d;
    return wrap(
      {
        x: seed.x - LINE.nx * offset + LINE.nx * s,
        y: seed.y - LINE.ny * offset + LINE.ny * s,
      },
      LINE,
      R,
    );
  }

  it("faces the reader where it leaves the crease", () => {
    const w = at(1e-9);
    close(w.theta, 0, 1e-9);
    close(w.normal.z, 1, 1e-9);
    close(w.pos.z, 0, 1e-9);
  });

  it("stands upright at the quarter turn, facing back toward the spine", () => {
    // θ = π/2 ⟹ N = −n: the sheet is on edge, its face turned back across the
    // crease. Getting this and the next one right is what stops the lighting
    // reading as a gradient painted on a flat page.
    const w = at((Math.PI / 2) * R);
    close(w.theta, Math.PI / 2, 1e-9);
    close(w.normal.x, -LINE.nx, 1e-9);
    close(w.normal.y, -LINE.ny, 1e-9);
    close(w.normal.z, 0, 1e-9);
    close(w.pos.z, R, 1e-9);
  });

  it("faces away at the half turn, two radii up", () => {
    const w = at(Math.PI * R);
    close(w.theta, Math.PI, 1e-9);
    close(w.normal.z, -1, 1e-9);
    close(w.pos.z, 2 * R, 1e-9);
  });

  it("keeps the normal unit-length and perpendicular to the crease axis", () => {
    // `(ny, −nx)` is the cylinder axis; nothing bends along it, so the normal can
    // never tilt out of the plane spanned by `n` and `ẑ`.
    for (let s = 0.001; s < Math.PI * R; s += 0.7) {
      const { normal } = at(s);
      close(Math.hypot(normal.x, normal.y, normal.z), 1, 1e-12, `|N| at s=${s}: `);
      close(normal.x * LINE.ny - normal.y * LINE.nx, 0, 1e-12, `axis at s=${s}: `);
    }
  });

  it("joins the flat base and the inverted flat region without a step", () => {
    const eps = 1e-7;
    for (const seam of [0, Math.PI * R]) {
      const before = at(seam - eps);
      const after = at(seam + eps);
      close(before.pos.x, after.pos.x, 1e-5, `seam ${seam} x: `);
      close(before.pos.y, after.pos.y, 1e-5, `seam ${seam} y: `);
      close(before.pos.z, after.pos.z, 1e-5, `seam ${seam} z: `);
      close(dot(before.normal, after.normal), 1, 1e-5, `seam ${seam} N: `);
    }
  });

  it("curls the corner short of the pointer by half the barrel's circumference", () => {
    /*
     * A consequence of conserving arc length, recorded because it is the one place
     * the curl visibly disagrees with the flat fold: the corner no longer sits
     * under the finger that is dragging it. The sheet spends `πR` of its length
     * going around the barrel, so the corner lands that far back along `n`.
     *
     * At the peak radius that is around 150 design units on a 560-wide page, which
     * is a quarter of the page. It is the honest reading of the deformation in
     * §3.3 and it is what a real curled sheet does when you pinch its corner
     * loosely — but if the lag reads as lost tracking rather than as paper once
     * it is on screen, the fix is to pre-compensate the pointer here and fold to a
     * point further out, not to break arc-length conservation.
     */
    const w = wrap(ORIGIN, LINE, R);
    const shortfall =
      (w.pos.x - POINTER.x) * LINE.nx + (w.pos.y - POINTER.y) * LINE.ny;
    close(shortfall, Math.PI * R, 1e-9);
    close(w.pos.z, 2 * R, 1e-9);
  });

  it("is all barrel when the flap is shallower than the half turn", () => {
    // A small peel: nothing gets far enough round to come back flat, and that is
    // correct. Clamping it away is what makes a peel look like a hinge.
    const shallow = crease(ORIGIN, { x: 520, y: 660 });
    const deepest = Math.max(
      ...[
        { x: 0, y: 0 },
        { x: SIZE.w, y: 0 },
        { x: SIZE.w, y: SIZE.h },
        { x: 0, y: SIZE.h },
      ].map((c) => c.x * shallow.nx + c.y * shallow.ny - shallow.d),
    );
    ok(deepest < Math.PI * R, "fixture should be a shallow peel");
    ok(wrap(ORIGIN, shallow, R).theta < Math.PI, "corner should still be on the barrel");
  });
});

describe("compensate — the curl's cost to the corner", () => {
  const SIZE: PageSize = { w: 560, h: 792 };

  it("does nothing at all at radius zero", () => {
    // The radius-zero identity above depends on this. Both ends of a turn land on the flat
    // reflection, and a crease shifted by even a fraction at R = 0 would put a step at the
    // handoff — which is the one thing §7 and §11 both forbid.
    for (const { size, origin, pointer } of folds(0x51de, 40)) {
      const line = crease(origin, pointer);
      const same = compensate(line, 0, size, 0);
      strictEqual(same.d, line.d);
      strictEqual(same.nx, line.nx);
      strictEqual(same.ny, line.ny);
    }
  });

  it("never rotates the crease, only slides it", () => {
    // The reason this shifts `d` instead of moving the pointer. `crease()` takes its normal from
    // `normalize(O − P)`, so nudging P would rotate the line and leave the renderer folding
    // around something the controller never measured.
    for (const { size, origin, pointer } of folds(0x7a11, 60)) {
      const line = crease(origin, pointer);
      const moved = compensate(line, 40, size, 0);
      strictEqual(moved.nx, line.nx);
      strictEqual(moved.ny, line.ny);
      ok(moved.d <= line.d + 1e-12, "the crease may only move toward the spine");
    }
  });

  it("lands the corner exactly on the pointer when the binding has room", () => {
    // The point of the whole thing, on the turns every non-drag gesture synthesises.
    for (const p of [0.15, 0.3, 0.5, 0.7, 0.88]) {
      const dir: Direction = 1;
      const cornerY = SIZE.h;
      const origin = originFor(dir, cornerY, SIZE);
      const pointer = bind(
        { x: cornerX(p, dir, SIZE), y: arcY(p, cornerY) },
        cornerY,
        dir,
        SIZE,
      );
      const r = radius(progressFrom(pointer.x, dir, SIZE), SIZE);
      const line = compensate(crease(origin, pointer), r, SIZE, spineFor(dir, SIZE));
      const landed = wrap(origin, line, r);
      close(landed.pos.x, pointer.x, 1e-9, `p=${p} x: `);
      close(landed.pos.y, pointer.y, 1e-9, `p=${p} y: `);
    }
  });

  it("never lets the sheet off its binding, on any drag a reader can make", () => {
    /*
     * The clamp, and why it exists. `bind()` hands back the furthest fold that keeps the sheet on
     * its spine, so a hard-dragged corner arrives with its crease sitting exactly on that limit —
     * and the unclamped `d − πR/2` then pushed it over on 75.8% of 9087 sampled drags, by as much
     * as 74.8 design units. That is the page flying off the book.
     */
    for (const dir of [1, -1] as Direction[]) {
      const spine = spineFor(dir, SIZE);
      for (const cornerY of [0, SIZE.h]) {
        const origin = originFor(dir, cornerY, SIZE);
        for (let x = -900; x <= 1500; x += 61) {
          for (let y = -300; y <= 1100; y += 97) {
            const pointer = bind({ x, y }, cornerY, dir, SIZE);
            const p = progressFrom(pointer.x, dir, SIZE);
            if (p <= 0.02 || p > 1) continue;
            const line = compensate(crease(origin, pointer), radius(p, SIZE), SIZE, spine);
            // `creaseOk`'s test, against the line actually drawn.
            const worst = spine * line.nx + (line.ny > 0 ? SIZE.h * line.ny : 0);
            ok(
              worst <= line.d + 0.01,
              `(${x}, ${y}) dir ${dir}: the drawn crease crosses the spine by ` +
                `${(worst - line.d).toFixed(2)}u`,
            );
          }
        }
      }
    }
  });

  it("takes every unit of room the binding has, and no more", () => {
    // Neither timid nor greedy: where there is room for the full πR/2 it takes it, and where
    // there is none it takes nothing rather than approximating.
    const dir: Direction = 1;
    const origin = originFor(dir, SIZE.h, SIZE);
    const line = crease(origin, { x: 100, y: SIZE.h });
    const spine = spineFor(dir, SIZE);
    const room = line.d - (spine * line.nx + (line.ny > 0 ? SIZE.h * line.ny : 0));

    // Plenty of room: the full shift.
    close(compensate(line, 4, SIZE, spine).d, line.d - (Math.PI * 4) / 2, 1e-9);
    // No room at all: no shift, rather than a negative one.
    const pinned: Crease = { ...line, d: line.d - room };
    close(compensate(pinned, 40, SIZE, spine).d, pinned.d, 1e-9);
    ok(room > 0, "the fixture should have room to begin with");
  });
});

describe("radius", () => {
  const SIZE: PageSize = { w: 560, h: 700 };

  it("is flat at both ends of the turn", () => {
    // The hard requirement. A turn that starts or ends curled is a turn that
    // steps into and out of the canvas.
    strictEqual(radius(0, SIZE), 0);
    close(radius(1, SIZE), 0, 1e-6);
  });

  it("clamps rather than folding back past either end", () => {
    strictEqual(radius(-0.2, SIZE), 0);
    close(radius(1.4, SIZE), 0, 1e-6);
  });

  it("peaks mid-turn, at a plausible fraction of the page", () => {
    const peak = radius(0.5, SIZE);
    close(peak, 0.085 * SIZE.w, 1e-9);
    for (const p of [0.1, 0.25, 0.75, 0.9]) ok(radius(p, SIZE) < peak, `p=${p}`);
  });

  it("scales with the page, so a curl is the same shape at any size", () => {
    close(radius(0.5, { w: 1120, h: 1400 }) / radius(0.5, SIZE), 2, 1e-9);
  });
});

describe("project", () => {
  const CENTRE: Point = { x: 560, y: 350 };

  it("is the identity on a resting page", () => {
    // §7's whole argument. At z = 0 the divide is by one, so a flat page through
    // the mesh is the flat page the DOM draws — no scale to match up, nothing to
    // tune, and no flash when one hands over to the other.
    for (const point of [
      { x: 0, y: 0 },
      { x: 1120, y: 700 },
      { x: 137.4, y: 612.9 },
      CENTRE,
    ]) {
      const screen = project({ ...point, z: 0 }, CENTRE);
      close(screen.x, point.x, 1e-9);
      close(screen.y, point.y, 1e-9);
    }
  });

  it("magnifies what lifts toward the reader, about the centre", () => {
    const lifted = project({ x: 0, y: 0, z: 90 }, CENTRE);
    const scale = CAMERA_Z / (CAMERA_Z - 90);
    ok(scale > 1);
    close(lifted.x, CENTRE.x + (0 - CENTRE.x) * scale, 1e-9);
    close(lifted.y, CENTRE.y + (0 - CENTRE.y) * scale, 1e-9);
  });

  it("holds the centre still whatever the height", () => {
    for (const z of [0, 20, 95.5, 240]) {
      const screen = project({ ...CENTRE, z }, CENTRE);
      close(screen.x, CENTRE.x, 1e-9);
      close(screen.y, CENTRE.y, 1e-9);
    }
  });

  it("never divides by zero at any radius the turn can reach", () => {
    // The sheet tops out at 2·R_MAX. Well clear of the camera, but the day someone
    // raises R_MAX this is the test that says how far they can go.
    const highest = 2 * radius(0.5, { w: 2000, h: 2000 });
    ok(highest < CAMERA_Z / 2, `2·R_max = ${highest} is too close to the camera`);
  });
});

describe("hinge — the hard cover swings instead of curling", () => {
  /*
   * The claim the whole `book` effect rests on is that this is a *rotation*. Everything
   * else about a board follows from that: the corner cannot lag, because nothing is
   * consumed going around a barrel; the silhouette is a straight edge, because a straight
   * edge stays straight under a rotation; and the two ends of the turn are exact, because
   * a rotation by 0 and by π are both isometries with closed forms.
   *
   * These are property tests over page shapes and spine sides rather than examples,
   * because the failure mode that matters is a sign error on one side of the spine — a
   * left-hand cover swinging away behind the desk instead of up toward the reader. A
   * single hand-picked case sits on one side and would not see it.
   */
  const SPINES = (size: PageSize) => [0, size.w];

  it("rotates x exactly, which is the part a reader sees the shape of", () => {
    /*
     * Not "rigid", and the difference is deliberate — see HINGE_LIFT. The lift is
     * compressed to keep a landscape cover out of the camera, so the sweep is an ellipse
     * and the distance from the spine is not conserved in 3D. What *is* exact is the
     * rotation in x, and everything visible follows from it: where the fore edge lands,
     * that the silhouette is a straight edge, and that the corner never lags.
     */
    const next = random(0xb0a4d);
    for (let i = 0; i < 400; i++) {
      const size: PageSize = { w: 200 + next() * 700, h: 200 + next() * 1000 };
      for (const spineX of SPINES(size)) {
        const point: Point = { x: next() * size.w, y: next() * size.h };
        const dx = point.x - spineX;
        for (const phi of [0, 0.3, Math.PI / 4, Math.PI / 2, 2.1, Math.PI]) {
          const out = hinge(point, spineX, phi);
          close(out.pos.x - spineX, dx * Math.cos(phi), 1e-9, `phi=${phi}: `);
        }
      }
    }
  });

  it("sweeps the ellipse HINGE_LIFT defines, and stays on it", () => {
    // (x/dx)² + (z/(HINGE_LIFT·|dx|))² = 1. The invariant that replaced rigidity, stated
    // so that changing HINGE_LIFT cannot quietly change the shape of the motion too.
    const next = random(0xe1115);
    for (let i = 0; i < 300; i++) {
      const size: PageSize = { w: 200 + next() * 700, h: 200 + next() * 1000 };
      for (const spineX of SPINES(size)) {
        // Away from the spine, or dx is zero and the ellipse degenerates to a point.
        const point: Point = { x: spineX === 0 ? 20 + next() * size.w : next() * size.w - 20, y: 0 };
        const dx = point.x - spineX;
        if (Math.abs(dx) < 1) continue;
        for (const phi of [0.2, 1, Math.PI / 2, 2.5]) {
          const out = hinge(point, spineX, phi);
          const a = (out.pos.x - spineX) / dx;
          const b = out.pos.z / (HINGE_LIFT * Math.abs(dx));
          close(a * a + b * b, 1, 1e-9, `phi=${phi}: `);
        }
      }
    }
  });

  it("never moves a point up or down the page", () => {
    const next = random(0x51de);
    for (let i = 0; i < 200; i++) {
      const size: PageSize = { w: 200 + next() * 700, h: 200 + next() * 1000 };
      const point: Point = { x: next() * size.w, y: next() * size.h };
      for (const spineX of SPINES(size)) {
        for (const phi of [0, 1, Math.PI / 2, 3, Math.PI]) {
          strictEqual(hinge(point, spineX, phi).pos.y, point.y);
        }
      }
    }
  });

  it("is the identity at phi = 0, so a resting cover is the page it stands in for", () => {
    const next = random(0x1de17);
    for (let i = 0; i < 200; i++) {
      const size: PageSize = { w: 200 + next() * 700, h: 200 + next() * 1000 };
      const point: Point = { x: next() * size.w, y: next() * size.h };
      for (const spineX of SPINES(size)) {
        const out = hinge(point, spineX, 0);
        close(out.pos.x, point.x);
        close(out.pos.y, point.y);
        close(out.pos.z, 0);
        // Facing the reader, exactly.
        close(out.normal.x, 0);
        close(out.normal.y, 0);
        close(out.normal.z, 1);
      }
    }
  });

  it("is the reflection about the spine at phi = PI, facing away", () => {
    const next = random(0xfeed1);
    for (let i = 0; i < 200; i++) {
      const size: PageSize = { w: 200 + next() * 700, h: 200 + next() * 1000 };
      const point: Point = { x: next() * size.w, y: next() * size.h };
      for (const spineX of SPINES(size)) {
        const out = hinge(point, spineX, Math.PI);
        // X ↦ 2·spineX − X: the board has landed open on the facing page.
        close(out.pos.x, 2 * spineX - point.x);
        close(out.pos.y, point.y);
        close(out.pos.z, 0, 1e-9);
        close(out.normal.z, -1);
      }
    }
  });

  it("lifts toward the reader from either side of the spine", () => {
    // The sign error this exists to catch: |dx|·sin, not dx·sin. On a left-hand cover
    // the signed form sends the board down behind the desk, where it is both invisible
    // and shadowing the wrong things.
    const size: PageSize = { w: 600, h: 800 };
    for (const spineX of SPINES(size)) {
      for (const phi of [0.4, Math.PI / 2, 2.4]) {
        // A point at the fore edge, whichever side that is.
        const foreX = spineX === 0 ? size.w : 0;
        const out = hinge({ x: foreX, y: 400 }, spineX, phi);
        ok(out.pos.z > 0, `spine=${spineX} phi=${phi}: z=${out.pos.z} should lift`);
      }
    }
  });

  it("reaches its highest at the half turn, inside the curl's own depth range", () => {
    // The compression is the point: a board and a barrel occupy the same depth, so
    // `depthRange` needs no case for either and the two sort against the base page on
    // the same scale. See HINGE_LIFT for the 9.1x blowup that forced this.
    const size: PageSize = { w: 600, h: 800 };
    const out = hinge({ x: size.w, y: 400 }, 0, Math.PI / 2);
    close(out.pos.z, HINGE_LIFT * size.w, 1e-9);
    ok(depthRange(size) >= out.pos.z, "depthRange must contain the hinge's reach");
  });

  it("stays flat: the board does not bow as it swings", () => {
    // Three points across the cover at one angle are collinear in xz, or the "board" is
    // a barrel with extra steps.
    const phi = 1.05;
    const pts = [0.25, 0.5, 0.75].map((f) => hinge({ x: f * 600, y: 0 }, 0, phi).pos);
    const slope = (pts[1].z - pts[0].z) / (pts[1].x - pts[0].x);
    const predicted = pts[0].z + (pts[2].x - pts[0].x) * slope;
    close(pts[2].z, predicted, 1e-9);
  });

  it("keeps the normal a unit vector at every angle", () => {
    const next = random(0x9a11);
    for (let i = 0; i < 300; i++) {
      const phi = next() * Math.PI;
      const out = hinge({ x: next() * 600, y: next() * 800 }, next() < 0.5 ? 0 : 600, phi);
      close(Math.hypot(out.normal.x, out.normal.y, out.normal.z), 1, 1e-9);
    }
  });

  it("stays clear of the camera even on the widest page a book can have", () => {
    /*
     * This test found a real bug rather than confirming a design. The first version of
     * `hinge` lifted the fore edge its own full distance from the spine, which is the true
     * rotation — and a 2000-unit-wide landscape leaf then reached 2000 against a camera at
     * 1800, so `project()` divided by a negative number and the cover came through the lens.
     * Even a 600-wide portrait leaf blew up 1.5x. `HINGE_LIFT` is the fix and this is the
     * guard on it.
     */
    const highest = hinge({ x: 2000, y: 0 }, 0, Math.PI / 2).pos.z;
    ok(highest < CAMERA_Z / 2, `a hinge reaching ${highest} is too close to the camera`);
  });
});
