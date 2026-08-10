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

${WRAP_GLSL}

void main() {
  Wrapped w = wrapPage(aGrid * uPage, uCrease, uRadius, 1.0);
  gl_Position = uLight * vec4(w.pos + vec3(uOrigin, 0.0), 1.0);
}
`;
