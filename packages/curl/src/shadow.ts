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
/** The visibility map is half that: it is about to be blurred, so detail is wasted. */
export const SHADOW_SOFT_SIZE = 512;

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
export function createShadowTargets(gl: WebGL2RenderingContext): ShadowTargets | null {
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
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RG8,
      SHADOW_SOFT_SIZE,
      SHADOW_SOFT_SIZE,
      0,
      gl.RG,
      gl.UNSIGNED_BYTE,
      null,
    );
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
  };
}

export function destroyShadowTargets(gl: WebGL2RenderingContext, targets: ShadowTargets): void {
  gl.deleteTexture(targets.depth);
  gl.deleteFramebuffer(targets.depthFbo);
  for (const texture of targets.soft) gl.deleteTexture(texture);
  for (const fbo of targets.softFbo) gl.deleteFramebuffer(fbo);
}
