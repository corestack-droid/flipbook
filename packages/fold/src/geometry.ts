/**
 * Corner-fold geometry.
 *
 * The page turn is a 2D reflection, not a 3D rotation. A sheet's home corner O
 * is dragged to a point P; the sheet folds across the perpendicular bisector of
 * OP, so the flap is the region containing O, mirrored across that line. O lands
 * exactly on P. That is what folding real paper does, and it is why the result
 * reads as physical rather than as a rotating rectangle.
 *
 * Everything here is pure and framework-free: it takes numbers and returns
 * polygons plus a CSS matrix, so the same engine drives the PDF viewer, the
 * catalogue builder, or a canvas renderer later.
 */

export interface Point {
  x: number;
  y: number;
}

export interface PageSize {
  w: number;
  h: number;
}

/** 1 turns a right-hand page leftward; -1 turns a left-hand page rightward. */
export type Direction = 1 | -1;

/** `[a, b, c, d, e, f]`, mapping `(x,y) → (ax + cy + e, bx + dy + f)`. */
export type Matrix2D = [number, number, number, number, number, number];

/**
 * The crease line, as `n · X = d` with `n` a unit vector.
 *
 * `f(X) = X·n − d` is positive on the flap side. `(ny, −nx)` runs along the
 * crease, which is the axis the 3D renderer curls the sheet around.
 */
export interface Crease {
  nx: number;
  ny: number;
  d: number;
}

export interface FoldGeometry {
  /** The folded flap, as a CSS `polygon(...)`. */
  flapClip: string;
  /** The part of the page still lying flat, as a CSS `polygon(...)`. */
  baseClip: string;
  /**
   * CSS `matrix(...)` reflecting the flap across the crease.
   *
   * Coefficients are rounded for a compact style string, which costs a few
   * thousandths of a pixel at page scale — invisible, but use `reflection`
   * when you need the exact transform.
   */
  matrix: string;
  /** The same reflection at full precision, for canvas/WebGL renderers. */
  reflection: Matrix2D;
  /** Crease angle in degrees, for orienting the gloss gradient. */
  angle: number;
  /** Raw polygons, for testing and for non-CSS renderers. */
  flapPolygon: Point[];
  basePolygon: Point[];
}

/** Below this the fold is degenerate; nudge it so the maths stays defined. */
const MIN_DRAG = 2;

/**
 * The perpendicular bisector of O→P, as `n · X = d`.
 *
 * Split out from `foldGeom` so that the 3D renderer in `@flipbook/curl` folds
 * around the *same* line rather than a second derivation of it. The cylindrical
 * wrap is a strict generalisation of the reflection below — identical at radius
 * zero — and that only stays provable while there is one crease in the codebase.
 */
export function crease(origin: Point, pointer: Point): Crease {
  let vx = origin.x - pointer.x;
  let vy = origin.y - pointer.y;
  let len = Math.hypot(vx, vy);
  if (len < MIN_DRAG) {
    // Out through the edge the home corner is on, so the whole page stays on the flat side. This
    // was `+MIN_DRAG` whatever the turn: right for a forward turn's corner on the page's right
    // edge, and for a backward turn's on the left (x = 0) it put the whole page on the side that
    // lifts — the sheet drawn folded over and out of view, the page beneath flashing up at the
    // start of every backward drag and swipe and through the last ~70ms of every spring-back.
    vx = origin.x > 0 ? MIN_DRAG : -MIN_DRAG;
    vy = 0;
    len = MIN_DRAG;
  }

  const nx = vx / len;
  const ny = vy / len;
  return {
    nx,
    ny,
    d: ((origin.x + pointer.x) / 2) * nx + ((origin.y + pointer.y) / 2) * ny,
  };
}

/**
 * Build the fold for corner `origin` dragged to `pointer`.
 *
 * The crease is the line `n · x = d` where `n` is the unit vector from P to O.
 * `f(x,y) > 0` is the flap side.
 */
export function foldGeom(
  origin: Point,
  pointer: Point,
  size: PageSize,
): FoldGeometry {
  const { nx, ny, d } = crease(origin, pointer);
  const f = (x: number, y: number) => x * nx + y * ny - d;

  const rect: Point[] = [
    { x: 0, y: 0 },
    { x: size.w, y: 0 },
    { x: size.w, y: size.h },
    { x: 0, y: size.h },
  ];

  const flapPolygon = clip(rect, f, true);
  const basePolygon = clip(rect, f, false);

  // Reflection across `n · x = d`: X ↦ X − 2(n·X − d)n.
  const reflection: Matrix2D = [
    1 - 2 * nx * nx,
    -2 * nx * ny,
    -2 * nx * ny,
    1 - 2 * ny * ny,
    2 * d * nx,
    2 * d * ny,
  ];

  return {
    flapClip: toCss(flapPolygon),
    baseClip: toCss(basePolygon),
    matrix: `matrix(${reflection.map((v) => v.toFixed(6)).join(",")})`,
    reflection,
    angle: Number(((Math.atan2(-ny, -nx) * 180) / Math.PI + 90).toFixed(1)),
    flapPolygon,
    basePolygon,
  };
}

/**
 * Sutherland–Hodgman clip of a convex polygon against a half-plane.
 *
 * `keepPositive` selects which side survives, which is how one crease yields
 * both the flap and the base from the same call shape.
 */
function clip(
  polygon: Point[],
  f: (x: number, y: number) => number,
  keepPositive: boolean,
): Point[] {
  const out: Point[] = [];
  const inside = (v: number) => (keepPositive ? v >= 0 : v <= 0);

  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const fa = f(a.x, a.y);
    const fb = f(b.x, b.y);

    if (inside(fa)) out.push(a);
    if (inside(fa) !== inside(fb)) {
      const t = fa / (fa - fb);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }

  return out;
}

function toCss(polygon: Point[]): string {
  if (polygon.length < 3) return "polygon(0 0, 0 0, 0 0)";
  return `polygon(${polygon
    .map((p) => `${p.x.toFixed(1)}px ${p.y.toFixed(1)}px`)
    .join(", ")})`;
}

/**
 * Is this fold physically possible for a sheet bound at the spine?
 *
 * A bound sheet cannot lift off its binding: the crease may never cross the
 * spine edge (`x = spineX`, `y ∈ [0, h]`). Without this test the page detaches
 * and flies free, which instantly breaks the illusion.
 */
export function creaseOk(
  origin: Point,
  pointer: Point,
  size: PageSize,
  spineX: number,
): boolean {
  // Deliberately not `crease()`: this one calls a sub-pixel drag feasible and
  // returns before there is a line to speak of, where `crease()` nudges it to a
  // defined one. Sharing the derivation would move that threshold from 1 to 2
  // and change which folds `bind` will allow.
  const vx = origin.x - pointer.x;
  const vy = origin.y - pointer.y;
  const len = Math.hypot(vx, vy);
  if (len < 1) return true;

  const nx = vx / len;
  const ny = vy / len;
  const d = ((origin.x + pointer.x) / 2) * nx + ((origin.y + pointer.y) / 2) * ny;

  // Worst case over the spine segment: whichever endpoint the normal favours.
  return spineX * nx + (ny > 0 ? size.h * ny : 0) <= d + 0.01;
}

/** Where the sheet's home corner sits for a given turn direction. */
export function originFor(dir: Direction, cornerY: number, size: PageSize): Point {
  return { x: dir > 0 ? size.w : 0, y: cornerY };
}

/** The spine edge the sheet is bound along, for a given turn direction. */
export function spineFor(dir: Direction, size: PageSize): number {
  return dir > 0 ? 0 : size.w;
}

/**
 * Pull an impossible fold back to the nearest possible one.
 *
 * When the pointer asks for a fold that would tear the sheet off its binding,
 * binary-search along O→P for the furthest feasible point and fold to that
 * instead. The consequences all read as correct physical behaviour: dragging a
 * bottom corner straight up folds nothing, because doing so would lift the
 * binding.
 */
export function bind(
  pointer: Point,
  cornerY: number,
  dir: Direction,
  size: PageSize,
  iterations = 18,
): Point {
  const origin = originFor(dir, cornerY, size);
  const spineX = spineFor(dir, size);

  if (creaseOk(origin, pointer, size, spineX)) return pointer;

  let lo = 0;
  let hi = 1;
  for (let i = 0; i < iterations; i++) {
    const t = (lo + hi) / 2;
    const candidate = {
      x: origin.x + (pointer.x - origin.x) * t,
      y: origin.y + (pointer.y - origin.y) * t,
    };
    if (creaseOk(origin, candidate, size, spineX)) lo = t;
    else hi = t;
  }

  return {
    x: origin.x + (pointer.x - origin.x) * lo,
    y: origin.y + (pointer.y - origin.y) * lo,
  };
}

/**
 * Corner position for a normalised turn progress `p ∈ [0,1]`.
 *
 * Programmatic turns (buttons, keys) synthesise a drag so they run through the
 * exact same path as a real one — there is no second code path to keep in sync.
 */
export function cornerX(p: number, dir: Direction, size: PageSize): number {
  return dir > 0 ? size.w - 2 * size.w * p : 2 * size.w * p;
}

/** The corner arcs rather than sliding flat, which is what a real page does. */
export function arcY(p: number, cornerY: number, lift = 64): number {
  return cornerY + (cornerY === 0 ? 1 : -1) * Math.sin(Math.PI * p) * lift;
}

/** Turn progress from a raw corner x, inverse of `cornerX`. */
export function progressFrom(px: number, dir: Direction, size: PageSize): number {
  return dir > 0 ? (size.w - px) / (2 * size.w) : px / (2 * size.w);
}

export const clamp = (n: number, min: number, max: number) =>
  Math.min(Math.max(n, min), max);
