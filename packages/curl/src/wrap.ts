import { clamp, crease, type Crease, type PageSize, type Point } from "@flipbook/fold";

/**
 * The curl deformation, as pure TypeScript.
 *
 * This is the CPU mirror of `shaders/leaf.vert.ts`, and the two must stay in
 * lockstep: this one is what the property tests assert against and what the
 * viewer hit-tests, the shader is what the reader sees. There is no third copy to
 * arbitrate between them, so a change here is a change there.
 *
 * A page lies in `x ∈ [0, w]`, `y ∈ [0, h]`, the same design units `book.ts`
 * derives from `medianAspect`. `z = 0` is flat and `+z` points at the reader.
 *
 * The sheet wraps around a cylinder lying along the crease: flat up to the
 * crease, around a barrel of radius `R`, then flat again and upside down once it
 * has passed the half turn. That last branch is the whole reason this generalises
 * cleanly — at `R = 0` the barrel vanishes and it reduces, term for term, to the
 * reflection `@flipbook/fold` has been shipping. `wrap.test.ts` holds it to that
 * to nine decimal places, which is what makes handing a frame back to the DOM at
 * the commit safe rather than hopeful.
 */

/** A point in page space. `z = 0` is the resting plane. */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface WrapPoint {
  /** Deformed position in page space, before the perspective divide. */
  pos: Vec3;
  /** Unit surface normal. `+ẑ` is a flat page facing the reader. */
  normal: Vec3;
  /** Signed distance from the crease. `> 0` is the flap side. */
  s: number;
  /** Wrap angle: 0 flat on the base, `π/2` upright, `π` fully turned over. */
  theta: number;
}

/**
 * Peak curl radius, as a fraction of page width.
 *
 * Tuning constant. Larger reads as softer, floppier stock; smaller as a stiff card that stays
 * flat and hinges. Below about 0.02 the curl stops being visible at all and you may as well use
 * the 2D fold.
 *
 * **Judged after the crease compensation and left where it was.** The expectation was that
 * committing `πR/2` of extra material would make the fold read considerably curlier than the flat
 * one and force this down. It does not, and the reason is worth keeping: that material is spent on
 * *reach*, not on curvature. Uncompensated, the corner fell `πR` short of the pointer and the flap
 * covered visibly less of the page than the 2D fold did; compensated, the two silhouettes land on
 * each other — same extent, same angle, same corner. What `R` still controls is how tight the roll
 * at the leading edge is, and that band is modest at 0.085.
 *
 * Compared at p = 0.5 against the flat fold's own baseline: 0.085, 0.070 and 0.055 differ only in
 * the tightness of that roll, and none of them changes where the sheet sits. The visible difference
 * between the two renderers at this radius is not curliness — it is that the flat fold's flap is
 * washed pale by its 86%-white gloss gradient and the curl's is the page's actual colour, lit.
 */
export const R_MAX_FRACTION = 0.085;

/** How sharply the radius comes up off the flat state at either end of a turn. */
export const R_CURVE = 0.65;

/**
 * Curl radius for a turn progress.
 *
 * **`R(0)` and `R(1)` must both be zero.** Both ends of a turn have to land on
 * the flat reflection geometry, because that is the frame the DOM takes back at
 * the commit and hands over at the start; anything else is a step. The curve
 * between them is free — this one opens quickly and holds, so the sheet reads as
 * paper rather than as a hinge that eases.
 *
 * Lives here rather than in `renderer.ts` because `wrap()` is what the tests
 * pin the endpoint identity against, and a radius the tests cannot see is a
 * radius that can drift away from zero unnoticed.
 */
export function radius(p: number, size: PageSize): number {
  const t = clamp(p, 0, 1);
  /*
   * The endpoints are returned exactly, not computed.
   *
   * `Math.sin(Math.PI)` is 1.2246e-16, not 0 — so `radius(1)` came out at 2.16e-9 on a 560-unit page
   * where the paragraph above requires zero. Geometrically that is nothing, and for a while it read
   * as pedantry. It was not: `leaf.frag`'s crease occlusion gates on `uRadius > 0.0`, so at `p = 1` a
   * 22% dark band switched on at full strength with the crease sitting exactly on the spine, for the
   * one frame before the commit removed the leaf. That is the black line down the middle of the book
   * on every flip, reported from the editor and visible for a few milliseconds — and `sin(0)` being
   * exactly 0 is the only reason the same thing did not happen at the other end of the turn.
   *
   * `#lastShadow` reads the same value, so the whole four-pass shadow chain also ran on that frame
   * for a caster 2e-9 units off the page.
   */
  if (t <= 0 || t >= 1) return 0;
  return R_MAX_FRACTION * size.w * Math.pow(Math.sin(Math.PI * t), R_CURVE);
}

/**
 * How far above the page the depth buffer has to reach.
 *
 * The curled sheet folds back over itself, so the same screen pixel is covered by two
 * or three different parts of one mesh and the nearest has to win. That needs a real
 * depth value, which needs a range to normalise the height into — the sheet never gets
 * further from the page than `2R`, and 5% of headroom keeps the nearest fragments off
 * the very edge of the clip volume.
 *
 * Worth stating because the first version of the renderer reasoned its way out of a
 * depth test entirely: every vertex leaves the shader at the same depth, so there is
 * nothing to sort. True, and the reason the fold tore into a comb of triangles — with
 * no depth, a self-overlapping surface resolves by index order, and index order is not
 * height.
 */
export function depthRange(size: PageSize): number {
  return 2 * R_MAX_FRACTION * size.w * 1.05;
}

/**
 * How high a hard cover's fore edge rises, as a fraction of page width.
 *
 * `2 · R_MAX_FRACTION` exactly, which is the height the curled sheet already reaches — so a
 * board and a barrel occupy the same depth range and `depthRange` above needs no case for
 * either. That is the reason for the number, and it is worth stating because a true rotation
 * would use 1.0 and the first version of this did.
 *
 * **A full-width lift is geometrically right and unusable, and the test that says so is in
 * `wrap.test.ts`.** A rotation carries the fore edge its own distance from the spine, so a
 * 1602-unit-wide page — a landscape leaf at the 900-unit design height — reaches 1602 against a
 * camera at `CAMERA_Z = 1800`. `project()` then scales it by `1800 / (1800 − 1602)`, which is
 * **9.1×**: the cover does not open, it swallows the screen and then passes through the lens.
 * Even a portrait 600-wide leaf reaches 1.5×.
 *
 * So the lift is compressed and the rotation in `x` is not. That split is the whole design:
 *
 *   - `pos.x = spineX + dx·cos φ` stays exact, so the fore edge lands precisely on its mirrored
 *     position at `φ = π`, the silhouette stays a straight edge sweeping an arc, and the corner
 *     never lags. Everything a reader can actually see the shape of comes from this line.
 *   - `pos.z` is a bounded lift, so the perspective bloom matches the curl's own 6% rather than
 *     fighting it, and the depth buffer sorts a board against the page beneath it on the same
 *     scale it sorts a barrel.
 *
 * The cost is that the sweep is an ellipse rather than a circle, so the motion is not rigid in
 * `z`. Nothing observes that: `z` reaches the reader only through the perspective divide and the
 * shading, and both of those are better served by this than by the true figure. What *is* rigid
 * is the part that draws the board, and `wrap.test.ts` holds it to that.
 */
export const HINGE_LIFT = 2 * R_MAX_FRACTION;

/** A unit vector in the xz-plane, with y flat. The hinge's normal is always one of these. */
function unitXZ(x: number, z: number): Vec3 {
  const len = Math.hypot(x, z);
  // The two components are `HINGE_LIFT·sin φ` and `cos φ`, which cannot both be zero for
  // any real φ — but a zero-length normal would blacken the whole board, so it is worth the
  // branch rather than the argument.
  if (len === 0) return { x: 0, y: 0, z: 1 };
  return { x: x / len, y: 0, z: z / len };
}

/**
 * Slide the crease toward the spine so the curled corner lands under the finger.
 *
 * Conserving arc length costs the corner `πR` of travel: the sheet spends that much of its
 * length going around the barrel, so it stops short of the pointer by the same amount — 27% of
 * a page width at the peak radius. Correct physics for a loosely pinched sheet, and it reads as
 * the paper having slipped out from under the cursor.
 *
 * The compensation is a *slide*, not a nudge of the pointer, and that distinction is the whole
 * design. `crease()` derives its normal as `normalize(O − P)`, so moving `P` rotates the crease
 * as well as translating it — the renderer would then be folding around a different line from
 * the one the controller measured progress against, and the two would drift apart over a drag.
 * Changing `d` alone translates the crease along `n` and leaves the normal exactly where it was,
 * so the controller and the renderer keep agreeing about the fold.
 *
 * `πR/2` is the right amount, exactly. The corner sits at `s = |OP|/2` from the crease; the
 * inverted-flat branch puts it at `X − n(2s − πR)`, so it lands on `P` when `2s − πR = |OP|`,
 * which is `s = (|OP| + πR)/2` — half a barrel-circumference further out than it was.
 *
 * **Clamped by the binding, and that clamp is not optional.** `bind()` returns the furthest fold
 * that does not tear the sheet off its spine, which means a hard-dragged corner arrives with its
 * crease sitting *exactly* on that limit. Sliding it any further toward the spine lifts the
 * binding — measured on 9087 bound drags, the unclamped shift violated it on 75.8% of them, by
 * up to 74.8 units. A sheet flying off its spine is the failure §3.2 exists to prevent, and it
 * is a much worse one than a lagging corner.
 *
 * So the shift takes whatever room the binding has and no more. What that buys, measured:
 *
 *   synthesized turns — buttons, keys, flicks, riffles, the visual suite:  lag 0.00u, fully gone
 *   free-hand drags:   75% clamped, median lag 122.5u → 79.8u, worst unchanged
 *
 * Where it clamps, the residual lag is not a defect. A bound sheet already at its limit has no
 * spare length, and curling consumes more of it than lying flat does — so the corner genuinely
 * cannot reach the pointer, and pretending otherwise would mean tearing the page off the book.
 *
 * Zero at `R = 0`, which keeps the radius-zero identity in `wrap.test.ts` exactly as it was: both
 * ends of every turn still land on the flat reflection.
 *
 * **Not tapered, and a taper was tried and reverted.** The settle tail — the sheet appearing to land
 * and then the crease finishing its arrival — looks like this constant's fault, because the shift is
 * proportional to `R` and `R = sin(πp)^0.65` decays slowly: at 10% of the turn remaining `R` is still
 * 47% of peak and the shift is 6.2% of page width, and `d(shift)/dp` is unbounded as `p` approaches
 * either end. All of that is true. The inference from it is not.
 *
 * The shift *subtracts* from `d`, and the two shrink together, so reducing the shift moves the drawn
 * crease further from where it ends up. Measured on the drawn crease `d'` over the tail of a forward
 * turn, travel and worst single frame step at 60fps on a 700ms turn:
 *
 *   no compensation      69.9u over the final 10%   worst step 10.1u
 *   this, untapered      36.2u                                  6.9u
 *   with a 0.18 taper    49.6u                                  9.6u
 *
 * The compensation *halves* the crease's remaining travel through the tail. Tapering it gives that
 * back. So if a tail is visible it is not this — `d` itself is still moving, because turn progress is
 * still advancing, and the place to look is the controller's tween rather than the radius.
 */
export function compensate(line: Crease, r: number, size: PageSize, spineX: number): Crease {
  if (r <= 0) return line;
  // `creaseOk`'s own test, rearranged: how far `d` can fall before the crease crosses the spine
  // edge at `x = spineX`, `y ∈ [0, h]`. The worst point on that edge is whichever end the
  // normal favours, which is what the `ny > 0` selects.
  const room = line.d - (spineX * line.nx + (line.ny > 0 ? size.h * line.ny : 0));
  return { ...line, d: line.d - clamp((Math.PI * r) / 2, 0, Math.max(0, room)) };
}

/**
 * Wrap one point of the flat page around the crease.
 *
 * `line` comes from `crease(origin, pointer)` — the same call `foldGeom` makes — passed through
 * `compensate` above. Pass the pointer through `bind()` first, as the controller already does: a
 * sheet that tears off its binding looks broken in 3D for exactly the reasons it does in 2D.
 */
export function wrap(point: Point, line: Crease, r: number): WrapPoint {
  const { nx, ny, d } = line;
  const s = point.x * nx + point.y * ny - d;

  // The base. Untouched, and exactly untouched.
  if (s <= 0) {
    return {
      pos: { x: point.x, y: point.y, z: 0 },
      normal: { x: 0, y: 0, z: 1 },
      s,
      theta: 0,
    };
  }

  // Half the barrel's circumference: how much sheet a full 180° turn consumes.
  const half = Math.PI * r;

  /*
   * Past the half turn — flat again, facing away, two radii off the page.
   *
   * Also the `r = 0` path for the entire flap, where `half` is 0 and this is the reflection
   * X ↦ X − 2(n·X − d)n written out. That identity is what `wrap.test.ts` holds to 1e-9 against
   * `foldGeom`, and it is why the cylindrical wrap is a generalisation of the flat fold rather than a
   * replacement for it.
   */
  if (s >= half) {
    const back = 2 * s - half;
    return {
      pos: { x: point.x - nx * back, y: point.y - ny * back, z: 2 * r },
      normal: { x: 0, y: 0, z: -1 },
      s,
      theta: Math.PI,
    };
  }

  /*
   * On the barrel.
   *
   * The sheet leaves the crease line travelling along `+n` and rolls up and back over it. Arc length
   * along `n` is preserved exactly — which is why the corner ends up short of the pointer, and why
   * `compensate` above exists.
   */
  const theta = s / r;
  const sin = Math.sin(theta);
  const cos = Math.cos(theta);
  // The point dropped perpendicularly onto the crease — the axis it rotates about.
  const cx = point.x - nx * s;
  const cy = point.y - ny * s;

  return {
    pos: {
      x: cx + nx * r * sin,
      y: cy + ny * r * sin,
      z: r * (1 - cos),
    },
    // ẑ·cos θ − n·sin θ. Flat at θ=0, upright at θ=π/2, inverted at θ=π.
    normal: { x: -nx * sin, y: -ny * sin, z: cos },
    s,
    theta,
  };
}

/**
 * Swing a point of a hard cover rigidly about the spine.
 *
 * A hardcover board does not deform, so none of `wrap()` applies to it: there is no crease
 * to roll around, no arc length to conserve, and no corner that can be dragged out of line
 * with the rest of the sheet. What there is instead is a hinge — one rotation, about the
 * vertical line `x = spineX`, by `phi` radians.
 *
 * This is why the effect had to be geometry rather than paint. `book` shipped for a long
 * while as a label with nothing behind it: `EFFECT_MODE` mapped it to `fold`, so it rendered
 * exactly as `magazine`, and the only trace of the intent was a `data-density="hard"`
 * attribute that nothing ever read. Shading a curl to look stiff does not work, because the
 * silhouette is wrong — a board's outline is a straight edge sweeping an arc, and a barrel's
 * is a curve that eats into the page.
 *
 * **Rigid in `x`, compressed in `z`, and the split is deliberate** — see `HINGE_LIFT` for the
 * measurement that forced it. `pos.x` is the exact rotation, so the fore edge lands precisely
 * on its mirrored position and the silhouette stays a straight edge; the lift is scaled to the
 * height the curl already reaches, because a true one puts a landscape cover through the camera.
 * Unlike the wrap there is nothing to compensate for either way — the corner lands under the
 * finger at every angle because a rotation never spends length going around a barrel.
 *
 * Both ends are exact, and both matter. At `phi = 0` this is the identity, so a resting cover
 * is the same pixels as the page it stands in for — the same property `project()` protects and
 * for the same reason. At `phi = π` it is the reflection about the spine with the normal
 * inverted, which is a cover lying open on the facing page: the state the turn commits into.
 *
 * `y` is untouched throughout. A hinge about a vertical axis cannot move a point up or down
 * the page, and writing it out makes that obvious to the next reader rather than implied.
 */
export function hinge(point: Point, spineX: number, phi: number): WrapPoint {
  const dx = point.x - spineX;
  // The lift goes with |dx|, not dx: a cover on either side of the spine rises *toward* the
  // reader. Signed, the left-hand cover would swing away behind the desk.
  const reach = Math.abs(dx);
  const sgn = dx >= 0 ? 1 : -1;
  const sin = Math.sin(phi);
  const cos = Math.cos(phi);
  /*
   * Proportional to the point's own distance from the spine, which is what keeps the board
   * flat. A uniform lift would bow it — every point the same height regardless of where it sits
   * across the cover — and a bowed board is the barrel this branch exists to avoid.
   */
  const lift = HINGE_LIFT * reach * sin;

  return {
    pos: { x: spineX + dx * cos, y: point.y, z: lift },
    /*
     * Perpendicular to the plane the board actually occupies, which is the compressed one
     * rather than the true rotation's — the shading reads this, so it has to describe the
     * surface being drawn. In the xz-plane the board runs along `(cos φ, HINGE_LIFT·sin φ)`,
     * so the normal is that turned a quarter turn and normalised. Flat at φ=0, inverted at
     * φ=π, and never zero-length in between.
     */
    normal: unitXZ(-sgn * HINGE_LIFT * sin, cos),
    /*
     * A hinge has no crease, so there is no distance from one. Reported as the distance from
     * the spine so the fragment shader's crease-occlusion term darkens the gutter of an
     * opening cover the way it darkens a curl's — the board is genuinely closest to the page
     * beneath it there, which is the thing that term is drawing.
     */
    s: reach,
    theta: phi,
  };
}

/**
 * Viewer distance, in design units.
 *
 * Matches the `perspective: 1800px` the coverflow effect already uses, so a page
 * that curls and a page that swings through coverflow agree about how far away
 * the reader is sitting.
 *
 * Named in full rather than `d`, which is taken: the crease offset and the camera
 * distance appear within a few lines of each other in the vertex shader.
 */
export const CAMERA_Z = 1800;

/**
 * The perspective divide, about the book's centre.
 *
 * Deliberately not a camera. At `z = 0` the scale is exactly 1 and this is the
 * identity, so **a resting page rendered through the mesh is the same pixels as
 * the DOM page it stands in for.** That is the property the whole commit handoff
 * rests on, and a general projection matrix does not hand it to you.
 */
export function project(pos: Vec3, centre: Point): Point {
  const scale = CAMERA_Z / (CAMERA_Z - pos.z);
  return {
    x: centre.x + (pos.x - centre.x) * scale,
    y: centre.y + (pos.y - centre.y) * scale,
  };
}

/**
 * Wrap and project in one call, for the corner readout and hit-testing.
 *
 * `centre` is the book's centre in the same page space — for a spread that is
 * `{ x: w, y: h / 2 }`, since a spread frame is two pages wide.
 */
export function wrapToScreen(
  point: Point,
  origin: Point,
  pointer: Point,
  r: number,
  centre: Point,
): Point {
  return project(wrap(point, crease(origin, pointer), r).pos, centre);
}
