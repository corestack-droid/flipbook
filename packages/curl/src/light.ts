/**
 * Lighting constants, and the only place they are written.
 *
 * They are interpolated into the shader source rather than typed a second time in
 * GLSL. That is not tidiness: `curl-mirror.mjs` checks the shader's shading against
 * these same numbers from Node, and a check that reads its own copy of a constant
 * cannot tell you the shader is using a different one.
 *
 * Everything here is in linear space and stays there. See §7 — the page texture
 * decodes to linear on fetch and the fragment shader encodes back exactly once, at
 * the end, so a constant tuned against a gamma-encoded value would be wrong by
 * different amounts at different brightnesses.
 */
import type { PageSize } from "@flipbook/fold";

/**
 * Where the light is, as a unit vector *from* the surface *toward* it.
 *
 * Upper-left and in front of the reader, which is where a desk lamp is and where
 * every convincing paper render puts it. `+z` is toward the viewer, so the positive
 * z means the light is on our side of the page rather than behind it.
 */
export const LIGHT_DIR = { x: -0.35, y: -0.55, z: 0.76 } as const;

/** Fill light. Paper in a room is never as dark as a single lamp would make it. */
export const AMBIENT = 0.34;

/** Blinn-Phong exponent. Paper is matte with a slight sheen, not plastic. */
export const SPEC_POWER = 24;

/**
 * How bright that sheen is.
 *
 * Restrained on purpose. An over-bright specular is the single easiest way to make
 * this look worse than the flat gradient it replaces — it reads as laminate, and the
 * eye is very good at telling laminate from paper.
 */
export const SPEC_INTENSITY = 0.16;

/** How far the crease's contact shadow reaches, as a fraction of page width. */
export const AO_WIDTH_FRACTION = 0.055;

/**
 * How dark the crease gets at its darkest.
 *
 * This is what makes the fold read as a physical crease rather than as a bend in a
 * lit sheet. It applies to both sides of the crease, because a real fold occludes
 * itself both ways.
 */
export const AO_MAX = 0.22;

/**
 * Ceiling on how much of the reverse page ghosts through.
 *
 * Low, and it has to stay low. Overdone, show-through stops looking like thin stock
 * and starts looking like a compositing bug.
 */
export const SHOWTHROUGH_MAX = 0.14;

/**
 * Darkest the cast shadow gets, before the page's own albedo.
 *
 * Lives here rather than in `shadow.ts` because the fragment shader interpolates it and
 * `light.ts` is the module the shaders read constants from. The first version had it in
 * `shadow.ts`, where it was defined and never used — so a fully occluded pixel went to
 * black, and the first lit shots had a hard black wedge under the leaf.
 */
export const SHADOW_STRENGTH = 0.45;

/** Fore-edge rim: how wide, in design units, and how dark. */
export const RIM_WIDTH = 2.2;
export const RIM_DARKEN = 0.35;

/**
 * The gutter, matching `.fb-page::after` in `styles.css` exactly.
 *
 * 18% at the spine, 4% at 5% across, transparent by 15%. Reproduced rather than
 * reinvented because the under-page carries this too, and has to — read the long
 * comment above that rule before changing a number here. It records a reader
 * watching a page arrive clean and then watching a dark band appear along its inner
 * edge at the commit, reported as "a shadow comes after a second, like it shows that
 * page flipping is finally done". A gutter that does not match the stylesheet's is
 * that bug again, in the other direction.
 */
export const GUTTER_STRENGTH = 0.18;
export const GUTTER_MID = 0.04;
export const GUTTER_MID_AT = 0.05;
export const GUTTER_END_AT = 0.15;
/** The gutter's colour, `rgb(30 25 18)` from the stylesheet, as sRGB bytes. */
export const GUTTER_TINT = { r: 30, g: 25, b: 18 } as const;

/**
 * sRGB byte → linear float.
 *
 * Used here and by `renderer.ts` because the shader needs its constants already linear:
 * everything between the texture fetch and the encode is linear space, so a tint interpolated
 * as a byte would be blended in the wrong one.
 */
export function toLinear(channel: number): number {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Crease occlusion falloff in design units, for a given page. */
export function aoWidth(size: PageSize): number {
  return AO_WIDTH_FRACTION * size.w;
}

/**
 * A number as a GLSL float literal.
 *
 * `0.34` interpolates as "0.34", but an integer-valued constant interpolates as "24",
 * which GLSL ES 3.00 rejects wherever a float is wanted — and it rejects it at
 * `create()`, which catches everything and returns null — and with no 2D fold left, that is a
 * book whose pages do not turn at all. So
 * every interpolated number goes through here.
 */
export function glslFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}
