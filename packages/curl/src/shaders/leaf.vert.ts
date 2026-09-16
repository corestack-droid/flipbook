import { WRAP_GLSL } from "./wrap.glsl.js";

/**
 * The leaf's vertex shader.
 *
 * The deformation itself lives in `wrap.glsl.ts` and is shared with the shadow pass;
 * what is here is the projection into the reader's view, which the shadow pass does
 * differently. See that file for the standing obligation to keep the GLSL and
 * `wrap.ts` in step.
 */
export const LEAF_VERT = /* glsl */ `#version 300 es

in vec2 aGrid;              // [0,1]² over the page

uniform vec2 uPage;         // page size, design units
uniform vec2 uOrigin;       // this page's offset within the frame
uniform vec2 uFrame;        // frame size: two pages wide for a spread
uniform vec2 uCentre;       // the point the perspective divide holds still
uniform float uCameraZ;     // viewer distance — matches perspective: 1800px
/** Height the depth buffer spans, so a sheet folded over itself sorts correctly. */
uniform float uDepthRange;

/** The crease, as (n.x, n.y, d): the line n·X = d, with n·X > d on the flap. */
uniform vec3 uCrease;
/** Curl radius. 0 at both ends of a turn, where this reduces to a flat fold. */
uniform float uRadius;
/** 1 for the turning leaf, 0 for a page lying flat. */
uniform float uWrap;
/**
 * 1 for a hard cover, which hinges about the spine instead of curling.
 *
 * A separate branch rather than a curl with a huge radius: a board's silhouette is a
 * straight edge sweeping an arc, and no radius makes a barrel look like that.
 */
uniform float uHard;
/** (spine x, hinge angle) — only read when uHard is set. */
uniform vec2 uHinge;

out vec2 vUv;
out vec3 vPos;              // frame-space position, for the lighting and the shadow
out vec3 vNormal;
/** (signed distance from the crease, wrap angle) — for crease AO and show-through. */
out vec2 vFold;
/** Toward the reader. Interpolated per fragment so the sheen moves across the curl. */
out vec3 vView;

${WRAP_GLSL}

void main() {
  vUv = aGrid;

  /*
   * Deformed in page-local space, then offset into the frame.
   *
   * The crease arrives in the same coordinates foldGeom uses — one page, spine at
   * x = 0 for a forward turn — so it can be handed straight through from the
   * controller without a change of basis. Adding the frame offset afterwards is what
   * lets one crease drive a leaf on either half of a spread.
   */
  vec2 local = aGrid * uPage;
  /*
   * An if/else, not a ternary.
   *
   * GLSL ES refuses the ?: operator on a struct type — "ternary operator is not allowed for
   * structures" — and this returns a Wrapped. Written as a ternary the shader does not
   * compile, which makes CurlRenderer.create() return null and the book fall back to no fold
   * at all, silently, on every machine. Every unit test still passed; opening the app in a
   * browser is what found it.
   */
  Wrapped w;
  if (uHard > 0.5) {
    w = hingePage(local, uHinge.x, uHinge.y, uWrap);
  } else {
    w = wrapPage(local, uCrease, uRadius, uWrap);
  }
  vec3 pos = w.pos + vec3(uOrigin, 0.0);

  vPos = pos;
  vNormal = w.normal;
  vFold = vec2(w.s, w.theta);
  /*
   * The reader's eye, at the camera distance above the book's centre.
   *
   * Per-vertex rather than a constant +z, because the specular has to be in the same
   * space as the perspective divide below — a highlight computed against a fixed view
   * direction sits in the wrong place on a page's outer corner, which is exactly where
   * a curl spends most of a turn.
   */
  vView = vec3(uCentre, uCameraZ) - pos;

  /*
   * The CSS-equivalent perspective divide, about the book's centre — not a camera.
   *
   * At z = 0 the scale is exactly one and this is the identity, so a resting page drawn
   * through the mesh is the same pixels as the DOM page it stands in for. That single
   * property is what makes the commit handoff free. A general projection matrix does
   * not give it to you, which is why there isn't one.
   */
  float scale = uCameraZ / (uCameraZ - pos.z);
  vec2 screen = uCentre + (pos.xy - uCentre) * scale;

  /*
   * Depth from height, because the sheet folds back over itself.
   *
   * The barrel carries the page up, over and back, so one screen pixel can be covered
   * by the flat base, the near side of the barrel and its far side at once — three
   * fragments from one draw call. Nearer has to win, and "nearer" is larger pos.z, so
   * the depth runs the other way: 0 for a page on the desk, negative as it lifts.
   *
   * The depth test is LEQUAL rather than LESS, which is what lets the leaf's own flat
   * region cover the base page it is lying on at the identical height. Under LESS that
   * region would fail the test and the turning sheet would be transparent where it had
   * not yet folded.
   */
  // Page space runs y-down; clip space runs y-up.
  vec2 ndc = screen / uFrame * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, -pos.z / uDepthRange, 1.0);
}
`;
