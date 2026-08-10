/**
 * The shadow pass's fragment shader.
 *
 * Deliberately empty. The shadow framebuffer has a depth texture and no colour
 * attachment, so there is nothing for this to write — the depth the rasteriser
 * produces *is* the output. WebGL2 still requires a fragment stage to link a program,
 * which is the only reason the file exists.
 */
export const SHADOW_FRAG = /* glsl */ `#version 300 es
precision highp float;

void main() {}
`;
