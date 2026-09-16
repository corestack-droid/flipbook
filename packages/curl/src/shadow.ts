import type { PageSize } from "@flipbook/fold";
import { LIGHT_DIR } from "./light.js";
import { depthRange } from "./wrap.js";

/**
 * The projected shadow the leaf casts on the page beneath it.
 *
 * This is the effect that most separates a real curl from a flat one, and it is the one
 * a CSS `drop-shadow` cannot do at all: a filter draws a blurred copy of the
 * silhouette, offset — a halo around the sheet, the same on every side, capped by the
 * filter's own blur radius at around 20px. What a lifted sheet actually does is throw a
 * shadow that stretches away from the light, tightens to nothing where the paper
 * touches the page, and sweeps across the spread as the sheet goes over. None of those
 * three is available from an offset silhouette.
 *
 * Three targets and five passes — a depth pass and four over quads, all but the first small:
 *
 *   1. depth      the leaf, from the light, into a 1024² depth texture. No colour.
 *   2. build      the page plane, sampled against that depth with 3×3 PCF, into a
 *                 512² RG8 map: occlusion in R, how far the caster is above the page
 *                 in G.
 *   3. blur ×2    separable Gaussian over R, radius scaled by G — contact hardening.
 *
 * The main pass then costs one texture fetch. That split is deliberate: the leaf's
 * fragment shader is the most-executed code in the viewer during a turn, and a
 * variable-radius kernel belongs in a 512² pass rather than in it.
 *
 * `RG8` rather than a float format on purpose. Occlusion and a normalised gap are both
 * fractions in [0,1], where 8 bits is 1/255 and invisible under a Gaussian; a float
 * target would need `EXT_color_buffer_float`, which is one more reason for
 * `create()` to return null on a machine that would otherwise have worked.
 */

/** §5's size. Enough for a 1120-unit spread at roughly one texel per design unit. */
export const SHADOW_MAP_SIZE = 1024;
/**
 * The visibility map's *long* axis. Half the depth map: it is about to be blurred, so detail is
 * wasted.
 *
 * The short axis follows the frame — see `softSize`. It used to be square, and that was the whole
 * of the hard-cornered shadow.
 */
export const SHADOW_SOFT_SIZE = 512;

/**
 * The visibility map's shape, for a frame.
 *
 * **Square texels in design units, and that is the entire point.** The map is built in frame space,
 * so a square map over a frame that is not square makes a texel a rectangle — 3.13 design units
 * across against 1.11 down on the 1600×566 fixture, a ratio of 2.8. The blur then walks its taps in
 * texels, one `1 / 512` for both passes, so the horizontal pass reached 2.8× as far *in design
 * units* as the vertical one from identical arithmetic. Measured on curl-p50: a vertical shadow edge
 * softened over 14px while a horizontal edge of the same magnitude took 2px, which is what read as a
 * dark block with hard corners rather than as a penumbra.
 *
 * Scaling the tap step per axis instead is the other way to write this, and it is worse: the step is
 * capped at 1.5 texels for continuity (see blur.frag), so equalising in design space by *widening*
 * the tight axis would need 4.2 texels and bring the comb back, and equalising by narrowing the wide
 * axis takes the penumbra to 2.5 design units, which is a hard shadow. Reshaping the target
 * equalises at the wide value — about 7 design units of falloff — with the cap untouched.
 *
 * The long axis keeps 512, so a spread's horizontal penumbra is exactly what it was and the cost
 * drops with the short axis: 512×181 on the fixture, a third of the texels.
 *
 * What this does *not* fix: the falloff is still a fraction of the frame rather than a fixed number
 * of design units, so a single-page frame gets a tighter shadow than a spread. That was true before
 * and is unchanged; it wants the tap step expressed in design units, which is blur.frag's contract
 * rather than an allocation.
 */
export function softSize(frame: PageSize): { w: number; h: number } {
  const scale = SHADOW_SOFT_SIZE / Math.max(frame.w, frame.h);
  // Eight is a floor rather than a size anyone will meet: it keeps a nonsense frame from asking for
  // a zero-height texture, which is an INVALID_VALUE and a dead framebuffer.
  return {
    w: Math.max(8, Math.round(frame.w * scale)),
    h: Math.max(8, Math.round(frame.h * scale)),
  };
}

/**
 * The gap, in design units, at which the penumbra reaches its widest.
 *
 * Roughly the height a leaf reaches at mid-turn (`2R`), so the blur is at full width
 * exactly when the sheet is furthest off the page.
 */
export function maxGap(size: PageSize): number {
  return depthRange(size);
}

/**
 * Widest blur radius, in texels of the soft map.
 *
 * This drives the *tap spacing* in `blur.frag`, which caps it — see the long note there. Read this
 * as "the gap at which the penumbra stops widening", not as its half-width: the kernel is five taps
 * over two passes, and the cap exists because a spacing wide enough to reach 12 texels leaves the
 * taps too far apart to describe a Gaussian at all.
 *
 * This comment used to claim a penumbra of about 26 design units. That was never what the code
 * produced. Before the cap the outermost tap sat at 28.8 texels — 63 design units — with four
 * unsampled texels between neighbours, so the figure described neither the intent nor the result.
 * With the cap the falloff is about 14 design units and is actually a falloff. Narrower than the
 * sentence that was here, and the sentence was fiction.
 *
 * 12 is kept because it is the gap-to-spacing scale the contact hardening is tuned around, not
 * because 12 texels are reached.
 */
export const SHADOW_BLUR_TEXELS = 12;

/**
 * Depth bias, in design units along the light ray.
 *
 * Slope-scaled, and the slope is a constant here: the receiver is always the flat page,
 * so `dot(n, L)` never changes and the whole correction folds into one number. Too
 * small and the page shadows itself in a stipple of moiré — the classic symptom of
 * comparing a depth against its own quantisation. Too large and the shadow detaches
 * from the sheet at the contact point, which is exactly where the eye is looking.
 */
const BIAS_UNITS = 1.6;

export interface ShadowTargets {
  depth: WebGLTexture;
  depthFbo: WebGLFramebuffer;
  /** Ping-pong pair for the build and the two blur passes. */
  soft: [WebGLTexture, WebGLTexture];
  softFbo: [WebGLFramebuffer, WebGLFramebuffer];
  /**
   * The shape the pair is currently allocated at, from `softSize`.
   *
   * Mutable, and read every frame for the viewport and for the blur's texel step. A frame's width
   * changes when the book goes from a cover to a spread, which is also when the light matrix is
   * rebuilt — so the two happen together and neither happens during a turn.
   */
  softW: number;
  softH: number;
}

/**
 * Frame space → light clip space, as a column-major mat4.
 *
 * An orthographic box around the whole frame and every height the sheet can reach,
 * looking along the light. Built from the page size, so it is computed once and not per
 * frame — the light does not move and neither does the book.
 *
 * `bias` and `span` come back with it because both are expressed in the depth units
 * this matrix creates, and deriving them anywhere else means deriving the box twice.
 */
export function lightMatrix(frame: PageSize, size: PageSize): {
  matrix: Float32Array;
  bias: number;
  span: number;
} {
  const length = Math.hypot(LIGHT_DIR.x, LIGHT_DIR.y, LIGHT_DIR.z);
  // Toward the surface, which is the direction the shadow map looks.
  const forward = {
    x: -LIGHT_DIR.x / length,
    y: -LIGHT_DIR.y / length,
    z: -LIGHT_DIR.z / length,
  };

  // Any reference not parallel to the light will do; +z is comfortably off-axis from a
  // lamp that is up, left and in front.
  const right = normalize(cross({ x: 0, y: 0, z: 1 }, forward));
  const up = normalize(cross(forward, right));

  const high = depthRange(size);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const x of [0, frame.w]) {
    for (const y of [0, frame.h]) {
      for (const z of [0, high]) {
        const point = { x, y, z };
        const vx = dot(point, right);
        const vy = dot(point, up);
        const vz = dot(point, forward);
        minX = Math.min(minX, vx);
        maxX = Math.max(maxX, vx);
        minY = Math.min(minY, vy);
        maxY = Math.max(maxY, vy);
        minZ = Math.min(minZ, vz);
        maxZ = Math.max(maxZ, vz);
      }
    }
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  // A little room at both ends of the depth range so nothing lands exactly on a clip
  // plane, where it would be discarded rather than shadowed.
  const spanZ = (maxZ - minZ) * 1.02 || 1;
  const nearZ = minZ - (maxZ - minZ) * 0.01;

  /*
   * Rows of the light-space transform, then the orthographic remap, multiplied out.
   *
   * Column-major, because that is what `uniformMatrix4fv` reads without a transpose —
   * WebGL2 has no `transpose` argument, unlike desktop GL.
   */
  const rows = [
    [(2 * right.x) / spanX, (2 * right.y) / spanX, (2 * right.z) / spanX, (-2 * minX) / spanX - 1],
    [(2 * up.x) / spanY, (2 * up.y) / spanY, (2 * up.z) / spanY, (-2 * minY) / spanY - 1],
    [
      (2 * forward.x) / spanZ,
      (2 * forward.y) / spanZ,
      (2 * forward.z) / spanZ,
      (-2 * nearZ) / spanZ - 1,
    ],
    [0, 0, 0, 1],
  ];

  const matrix = new Float32Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) matrix[column * 4 + row] = rows[row][column];
  }

  // The bias is in clip depth, which spans 2 over `spanZ` design units.
  return { matrix, bias: (BIAS_UNITS * 2) / spanZ / 2, span: spanZ };
}

const cross = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const dot = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
  a.x * b.x + a.y * b.y + a.z * b.z;
const normalize = (v: { x: number; y: number; z: number }) => {
  const length = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / length, y: v.y / length, z: v.z / length };
};

/**
 * Allocate the three targets.
 *
 * Returns null rather than throwing if the driver declines any of them, so
 * `CurlRenderer.create` can fall through to a curl with no cast shadow rather than to
 * no curl at all — a page that curls without a shadow still looks far better than a
 * flat fold, and it is not worth losing the whole effect over a framebuffer.
 */
export function createShadowTargets(
  gl: WebGL2RenderingContext,
  shape: { w: number; h: number },
): ShadowTargets | null {
  /*
   * Everything made so far, so a bail can hand it back.
   *
   * Four of the five exits below are failure paths, and each of them used to abandon whatever had
   * already been allocated — the second soft target failing stranded the depth texture, its
   * framebuffer, and the first soft pair. Only reachable on a driver that is already refusing
   * allocations, which is exactly when leaking three textures and three framebuffers is least
   * affordable. `destroyShadowTargets` below does the same job for the success path.
   */
  const made: { textures: WebGLTexture[]; buffers: WebGLFramebuffer[] } = {
    textures: [],
    buffers: [],
  };
  const abandon = (): null => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    for (const texture of made.textures) gl.deleteTexture(texture);
    for (const buffer of made.buffers) gl.deleteFramebuffer(buffer);
    return null;
  };

  const depth = gl.createTexture();
  const depthFbo = gl.createFramebuffer();
  if (depth) made.textures.push(depth);
  if (depthFbo) made.buffers.push(depthFbo);
  if (!depth || !depthFbo) return abandon();

  gl.bindTexture(gl.TEXTURE_2D, depth);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.DEPTH_COMPONENT24,
    SHADOW_MAP_SIZE,
    SHADOW_MAP_SIZE,
    0,
    gl.DEPTH_COMPONENT,
    gl.UNSIGNED_INT,
    null,
  );
  // NEAREST: a depth texture read without a comparison sampler is not filterable
  // everywhere, and the softening happens two passes later anyway.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  // Clamped, so a leaf hanging off the edge of the light's box does not wrap round and
  // cast its shadow on the far side of the book.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.bindFramebuffer(gl.FRAMEBUFFER, depthFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    return abandon();
  }

  const soft: WebGLTexture[] = [];
  const softFbo: WebGLFramebuffer[] = [];
  for (let i = 0; i < 2; i++) {
    const texture = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (texture) made.textures.push(texture);
    if (fbo) made.buffers.push(fbo);
    if (!texture || !fbo) return abandon();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, shape.w, shape.h, 0, gl.RG, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      return abandon();
    }
    soft.push(texture);
    softFbo.push(fbo);
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return {
    depth,
    depthFbo,
    soft: soft as [WebGLTexture, WebGLTexture],
    softFbo: softFbo as [WebGLFramebuffer, WebGLFramebuffer],
    softW: shape.w,
    softH: shape.h,
  };
}

/**
 * Re-shape the visibility map for a frame that changed width.
 *
 * `texImage2D` on the existing textures rather than new ones: the framebuffers keep their
 * attachments, so this is two allocations and no object churn. Completeness is re-checked anyway —
 * a driver that refuses is refusing at the exact moment nothing else is going wrong, and the caller
 * turns the cast shadow off rather than drawing through a dead framebuffer for the rest of the
 * session. That is the same bargain `createShadowTargets` makes by returning null.
 *
 * Never called during a turn: the only thing that changes a frame's width is a cover becoming a
 * spread, which is also when the light matrix is rebuilt.
 */
export function reshapeShadowTargets(
  gl: WebGL2RenderingContext,
  targets: ShadowTargets,
  shape: { w: number; h: number },
): boolean {
  if (targets.softW === shape.w && targets.softH === shape.h) return true;
  for (let i = 0; i < 2; i++) {
    gl.bindTexture(gl.TEXTURE_2D, targets.soft[i]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, shape.w, shape.h, 0, gl.RG, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.softFbo[i]);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return false;
    }
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  targets.softW = shape.w;
  targets.softH = shape.h;
  return true;
}

export function destroyShadowTargets(gl: WebGL2RenderingContext, targets: ShadowTargets): void {
  gl.deleteTexture(targets.depth);
  gl.deleteFramebuffer(targets.depthFbo);
  for (const texture of targets.soft) gl.deleteTexture(texture);
  for (const fbo of targets.softFbo) gl.deleteFramebuffer(fbo);
}
