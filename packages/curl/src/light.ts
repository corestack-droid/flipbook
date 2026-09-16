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
 * How steep the lifted flap is allowed to be shaded as, as a slope (rise over run).
 *
 * The flap is drawn *flat*: past the half turn `wrap()` puts every point at `z = 2R` with the
 * normal pinned to `(0, 0, -1)`, an axis-aligned constant. That is not a defect in the geometry —
 * both ends of a turn have to land on the flat reflection, and the corner has to land under the
 * finger — but it means the largest area on screen through most of a turn had *no shading at all*.
 * Measured on a fresh capture before this existed: two 60×60 boxes on the flap 130px apart both
 * came back at mean luma 226.0, sd 0.00, against sd 55.9 on the roll beside them.
 *
 * Paper does not do that. The crest of the fold is the highest line on the sheet and the flap
 * descends from it to a free corner the reader is pinching against the desk — so the flap is a
 * ramp, and `shaders/leaf.frag` shades the ramp the sheet physically is while the mesh keeps the
 * flat one it has to keep. The slope comes out of the geometry rather than being chosen: `2R` of
 * height shed over the flap's own cross-section, as a half-cosine, which is 0 at the crest and 0
 * at the free edge and therefore joins the lit barrel with no seam at either end.
 *
 * On the 800×566 fixture that slope reaches 2.02 at p = 0.30 (the flap is only 92 units deep
 * there), 0.85 at p = 0.50, 0.42 at 0.70, 0.18 at 0.88 and 0.06 at 0.97 — it dies with the turn,
 * which is what §7 requires of everything the fold adds.
 *
 * The cap is 45°, and it is about the sliver at the flap's tip rather than about taste: where the
 * crease leaves the page the cross-section goes to nothing and the slope runs away, so a few
 * fragments would be shaded as an edge-on sheet. Past 45° the diffuse response is flat anyway —
 * this lamp is 40.6° off vertical, so tilting further only walks back down the other side.
 */
export const FLAP_SLOPE_MAX = 1.0;

/**
 * How dark the flap gets across the ramp, at its darkest.
 *
 * This is the painted one, and it is painted on purpose. The two derived terms below and above are
 * both real and both measured, and on a *forward* turn they very nearly cancel: this lamp sits
 * 40.6° off vertical and a forward turn ramps the flap toward it, so the tilt is worth at most
 * +7.5% while the ridge takes 5.4% back. Net +14 luma levels at the crest and +2 at the free edge,
 * measured on the 800×566 fixture at p = 0.5 — which is a real gradient where there was none, and
 * still not a sheet that reads as curved. A backward turn ramps the other way and measures −38
 * levels from the same code, which is what the forward one has to hold its own against.
 *
 * So the difference is made up the way the reference product makes the whole effect: with paint.
 * The reference product's interior pages are a rigid flat 2D fold with no curvature anywhere, and everything that
 * reads as a rolled, lifted sheet comes from three gradients recomputed per frame — a flap gradient
 * running transparent → black → white at the crease, a cast-shadow band further out, and a
 * box-shadow peaking mid-turn. We already have the other two for real, and better: the cast shadow
 * is projected from the sheet's own depth and tightens where the paper touches down. This is the
 * first one.
 *
 * What keeps it honest rather than decorative:
 *
 *   - it is zero at the crest and zero at the free edge, so it meets the lit barrel with no step
 *     at the tangent line and leaves the silhouette its contrast against the cast shadow;
 *   - it is scaled by the fold's own steepness, `πR` over the flap's local cross-section, so it
 *     grows and dies with the turn instead of sitting on the sheet at constant strength — the
 *     mistake the crease band shipped with for a long time, and the reason there was a black line
 *     down the middle of the book on the last frame of every flip;
 *   - it peaks a third of the way across the flap rather than at the crease, which leaves the crest
 *     itself as the brightest line on the sheet. That is the reference's terminal white stop, except
 *     that here it is the sheet's own albedo with the roll's real shading falling away on one side
 *     and this on the other.
 *
 * 0.26 was arrived at by looking, at 0.20 and at 0.26, on a real document rather than on the neon
 * fixture — `curl:shots --slug yaajsngj`, whose pages are photographs of white paper and therefore
 * the hardest case there is for a gradient. 0.20 measured 22 luma levels across the flap at p = 0.5
 * and read as a tint; 0.26 measures 25 and reads as a sheet with a curve in it. Both are in the same
 * register as `AO_MAX`'s 0.22 on purpose: the crease band and this are the two darkenings the fold
 * paints, and neither should out-shout the other.
 *
 * For scale, the same code on a backward turn measures 56 levels, because there the derived tilt
 * darkens instead of brightening and the two agree rather than cancelling. That asymmetry is the
 * lamp being in one place while the sheet turns both ways, and it is left in: it is the only thing
 * here that tells a reader which way the page went.
 */
export const FLAP_SHADE = 0.26;

/**
 * How much of the room the fold's own ridge takes away from the flap.
 *
 * The crest stands above every point of the ramp behind it, in one long line, so it blocks a wedge
 * of sky. `0.5` is not a taste: an infinite ridge at elevation `ε` blocking one half-plane removes
 * `sin²(ε) / 2` of a cosine-weighted hemisphere, and this is that half. The flap's own geometry
 * supplies `ε` — measured across the flap at p = 0.5 it runs 0° at the crest to 31° at the free
 * edge, which is 13% of the fill light and 5.4% of the sheet's brightness.
 *
 * Small on its own, and it is the only term here that darkens *regardless* of which way the sheet
 * is turning. The tilt above is signed — a forward turn ramps toward this lamp and brightens by up
 * to 7.5%, a backward one ramps away and loses up to 34% — so without this the two directions
 * would have nothing in common.
 */
export const FLAP_RIDGE = 0.5;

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
