/**
 * The shadow pass's vertex shader.
 *
 * The same deformation as `leaf.vert.ts`, projected into light space instead of into
 * the reader's. It has to be the same deformation — a caster that curls differently
 * from the sheet casts a shadow that belongs to a different page — so the wrap is
 * included from one place and the two shaders differ only in their last three lines.
 *
 * Depth only: there is no colour attachment on the shadow framebuffer at all.
 */
import { WRAP_GLSL } from "./wrap.glsl.js";

export const SHADOW_VERT = /* glsl */ `#version 300 es

in vec2 aGrid;

uniform vec2 uPage;
uniform vec2 uOrigin;
uniform vec3 uCrease;
uniform float uRadius;
/** Frame space → light clip space, built once per page size in shadow.ts. */
uniform mat4 uLight;
/** 1 for a hard cover. Must track the leaf pass's own uHard exactly — see below. */
uniform float uHard;
/** (spine x, hinge angle) — only read when uHard is set. */
uniform vec2 uHinge;

${WRAP_GLSL}

void main() {
  /*
   * The same branch as the leaf pass, for the same reason the wrap is shared: a board
   * that hinges in the reader's view and curls in the light's would cast the shadow of
   * a page that is not there. An opening cover throws the largest shadow in the book,
   * so getting this wrong would be the most visible way to get it wrong.
   */
  vec2 local = aGrid * uPage;
  // An if/else for the same reason as the leaf pass: GLSL ES refuses a ternary on a struct.
  Wrapped w;
  if (uHard > 0.5) {
    w = hingePage(local, uHinge.x, uHinge.y, 1.0);
  } else {
    w = wrapPage(local, uCrease, uRadius, 1.0);
  }
  gl_Position = uLight * vec4(w.pos + vec3(uOrigin, 0.0), 1.0);
}
`;
