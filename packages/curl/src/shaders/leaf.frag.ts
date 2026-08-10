import { R_MAX_FRACTION } from "../wrap.js";
import {
  AMBIENT,
  AO_MAX,
  AO_WIDTH_FRACTION,
  GUTTER_END_AT,
  GUTTER_MID,
  GUTTER_MID_AT,
  GUTTER_STRENGTH,
  GUTTER_TINT,
  LIGHT_DIR,
  RIM_DARKEN,
  RIM_WIDTH,
  SHADOW_STRENGTH,
  SHOWTHROUGH_MAX,
  SPEC_INTENSITY,
  SPEC_POWER,
  glslFloat as f,
  toLinear,
} from "../light.js";

/**
 * The leaf's fragment shader.
 *
 * Everything below happens in linear space, between one texture fetch that decodes
 * sRGB and one encode back at the very bottom. §7 treats that as a correctness
 * requirement rather than a preference, and it is: the commit hides a canvas and
 * shows a DOM page in its place, so a page lit in the wrong space is a visible flash
 * at every single turn.
 *
 * The constants come from `light.ts` and are interpolated in, so there is one copy of
 * each. `curl-mirror.mjs` reads the same module when it checks the shading against
 * the normals `wrap.ts` predicts.
 */
export const LEAF_FRAG = /* glsl */ `#version 300 es
precision highp float;
/*
 * Samplers too, and this is not decoration. GLSL ES 3.00 defaults fragment samplers to lowp, and a
 * texture lookup returns its sampler's precision — so on a tile-based GPU that honours lowp (fp16
 * or less) the decoded-linear page would come back at about 1/256, collapsing everything below
 * linear 0.004 and blowing the worst-channel gate that curl-probe.mjs exists to hold. Desktop
 * drivers promote to fp32, which is why the probe never caught it. blur.frag had this line and
 * this file did not.
 */
precision highp sampler2D;

const vec3 LIGHT = normalize(vec3(${f(LIGHT_DIR.x)}, ${f(LIGHT_DIR.y)}, ${f(LIGHT_DIR.z)}));
const float AMBIENT = ${f(AMBIENT)};
const float SPEC_POWER = ${f(SPEC_POWER)};
const float SPEC_INTENSITY = ${f(SPEC_INTENSITY)};
const float AO_MAX = ${f(AO_MAX)};
/* uAoWidth / peak radius. Both are a fixed fraction of the page width, so dividing uRadius by
   uAoWidth and scaling by this gives the curl as a fraction of its peak, with no page size. */
const float AO_CURL_PER_WIDTH = ${f(AO_WIDTH_FRACTION / R_MAX_FRACTION)};
const float SHOWTHROUGH_MAX = ${f(SHOWTHROUGH_MAX)};
const float RIM_WIDTH = ${f(RIM_WIDTH)};
const float RIM_DARKEN = ${f(RIM_DARKEN)};
const float GUTTER_STRENGTH = ${f(GUTTER_STRENGTH)};
const float GUTTER_MID = ${f(GUTTER_MID)};
const float GUTTER_MID_AT = ${f(GUTTER_MID_AT)};
const float GUTTER_END_AT = ${f(GUTTER_END_AT)};
const vec3 GUTTER_TINT = vec3(${f(toLinear(GUTTER_TINT.r))}, ${f(toLinear(GUTTER_TINT.g))}, ${f(toLinear(GUTTER_TINT.b))});
const float SHADOW_STRENGTH = ${f(SHADOW_STRENGTH)};

in vec2 vUv;
in vec3 vPos;
in vec3 vNormal;
in vec2 vFold;                  // (signed distance from the crease, wrap angle)
in vec3 vView;                  // unit vector from the surface toward the reader

/** The side of the leaf facing the reader at the start of the turn — the recto. */
uniform sampler2D uFace;
/** Its reverse: the verso, which becomes the next spread's other page. */
uniform sampler2D uBack;
/** Flat paper, for a face whose texture did not arrive in time (§6.5). */
uniform vec3 uPaper;
uniform float uHasFace;
uniform float uHasBack;

uniform vec2 uPage;
/** How far the crease's contact shadow reaches, in design units. */
uniform float uAoWidth;
/** 1 for the turning leaf, 0 for a page lying flat. */
uniform float uWrap;
/** Curl radius this frame, so shading can fade out as the sheet flattens. */
uniform float uRadius;

/**
 * Which edge of this page is the spine, for the gutter: -1 left, +1 right, 0 none.
 *
 * The leaf gets 0. Its gutter would have to travel with the sheet as it turns and
 * arrive exactly on the landed page's own gutter, and the DOM does not draw one on
 * the flap either — so agreeing with the DOM here means drawing nothing.
 */
uniform float uGutter;

/**
 * Which edge of the leaf is bound: -1 for u=0, +1 for u=1, 0 for neither.
 *
 * The fore-edge rim skips it. A bound leaf has no free edge at the spine, and darkening
 * it draws a line down the middle of the book.
 */
uniform float uSpine;

/** 1 while the shadow map is live; 0 when theme.pageShadow is off (§5). */
uniform float uHasShadow;
uniform sampler2D uShadow;
uniform vec2 uFrame;

/**
 * Harness-only output selector. 0 is the shaded page and the only value that ships.
 *
 * It earns its place in the shipped shader by being the only way to close a hole that
 * scripts/curl-mirror.mjs documented and could not reach. That check reads the page texture as
 * a coordinate channel, and shading multiplies the channel — so once there was lighting,
 * the geometry check was decoding brightness as position. Worse, the normal itself was
 * unverifiable: gl_FrontFacing picks the face, so flipping vNormal's sign changed
 * nothing observable, and a sign flip in the GLSL alone would have gone unnoticed.
 *
 *   1  the page's own colour, unshaded — the geometry readout, immune to lighting
 *   2  the surface normal, mapped into [0,1] and written raw — the normal readout
 *
 * The cost is two branches on a uniform, which is uniform control flow and free. The
 * renderer only ever sets this from setDebug, which nothing in book.ts calls.
 */
uniform int uDebug;

out vec4 fragColour;

/*
 * Linear → sRGB, written out rather than left to the framebuffer.
 *
 * The default framebuffer's encoding is not something to rely on: it varies with how
 * the context was created and with what the compositor does afterwards. The page
 * arrives linear (the texture is SRGB8_ALPHA8, so the fetch decodes it), all the
 * shading happens linear, and it is encoded back exactly once, here.
 *
 * The threshold and the coefficients are the sRGB transfer function as specified, not
 * an approximation. The gamma-2.2 shortcut was tried and measured against the DOM
 * page: worst channel 8, mean 1.81, where this version manages worst 2 and mean 0.20.
 * Eight levels is twice what the viewer has already had reported as a page that
 * "stops rather than lands" — and scripts/curl-probe.mjs gates on the worst channel
 * precisely because the shortcut slipped past the clustered-pixel rule.
 */
vec3 toSrgb(vec3 linear) {
  vec3 low = linear * 12.92;
  vec3 high = 1.055 * pow(max(linear, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(high, low, step(linear, vec3(0.0031308)));
}

/**
 * The gutter, as a darkening amount across the page.
 *
 * A three-stop ramp, the same three stops as .fb-page::after: full at the spine, a
 * quarter of that a twentieth of the way across, gone by 15%.
 */
float gutter(float u) {
  if (uGutter == 0.0) return 0.0;
  // Distance from the spine edge, normalised across the page.
  float t = uGutter > 0.0 ? u : 1.0 - u;
  if (t >= GUTTER_END_AT) return 0.0;
  return t < GUTTER_MID_AT
    ? mix(GUTTER_STRENGTH, GUTTER_MID, t / GUTTER_MID_AT)
    : mix(GUTTER_MID, 0.0, (t - GUTTER_MID_AT) / (GUTTER_END_AT - GUTTER_MID_AT));
}

/**
 * How much light reaches this point, from the shadow map (§5).
 *
 * The map holds visibility already blurred and contact-hardened, in frame space, so
 * this is one fetch. Doing the depth comparison and the softening here instead would
 * put a variable-radius kernel in the middle of the most-executed shader in the
 * viewer, for a result no different.
 */
float shadowed() {
  if (uHasShadow < 0.5) return 0.0;
  /*
   * The sheet receives its own cast shadow only where it is still flat.
   *
   * That region is the same plane the map was built for. Its curled part is not, and
   * sampling the map there makes the barrel shadow itself with the silhouette of its own
   * projection — measured as a hard black band across the roll, which is what the first
   * lit shots showed. Curvature is already shaded by the crease occlusion and the
   * diffuse term; it does not need a cast shadow of itself as well.
   */
  if (uWrap > 0.5 && vFold.x > 0.0) return 0.0;
  return texture(uShadow, vPos.xy / uFrame).r * SHADOW_STRENGTH;
}

void main() {
  /*
   * Which page this fragment shows, and where on it.
   *
   * A leaf carries the recto on one side and the verso on the other, and the reader
   * sees the recto until the sheet passes upright and the verso after. gl_FrontFacing
   * is exactly that test: the mesh is wound so a flat page faces front, and the
   * triangles reverse in screen space as the barrel takes them past 90°.
   *
   * The verso samples at 1 − u because a leaf hinges about the spine, so its two
   * faces run in opposite directions across the sheet. The DOM renderer says the same
   * thing in CSS — the flap face carries translateX(w) scaleX(-1) — and both have to
   * agree, or the reverse page reads backwards for one frame at the handoff.
   *
   * Worth checking deliberately rather than trusting: reversed, this shows the correct
   * page content in the correct place with a mirrored image, which at a glance on a
   * photograph of a page looks like nothing at all.
   */
  vec2 backUv = vec2(1.0 - vUv.x, vUv.y);
  vec4 page;
  vec4 reverse;
  float has;
  if (gl_FrontFacing) {
    page = texture(uFace, vUv);
    reverse = texture(uBack, backUv);
    has = uHasFace;
  } else {
    page = texture(uBack, backUv);
    reverse = texture(uFace, vUv);
    has = uHasBack;
  }

  vec3 albedo = mix(uPaper, page.rgb, has);
  float alpha = mix(1.0, page.a, has);

  // The normal has to face the reader on whichever side of the sheet we are on, or the
  // back of the leaf comes out lit from behind — which reads as the correct page
  // arriving inexplicably dark, and is subtle enough to ship.
  vec3 normal = normalize(gl_FrontFacing ? vNormal : -vNormal);
  vec3 view = normalize(vView);

  /* — diffuse and ambient ————————————————————————————————
   *
   * This replaces the static linear-gradient the DOM path paints over the flap. The
   * difference is the whole point of the exercise: that gradient rotated *with* the
   * sheet, so the highlight was painted on and travelled with the paper. This one comes
   * from the surface, so the highlight sits still in the room and the paper moves
   * through it.
   *
   * **Relative to a flat page, not absolute**, and this is a correctness requirement
   * rather than a preference.
   *
   * The page images are already pictures of flat, lit paper. Shading them absolutely
   * lights them a second time: a page facing the reader came out at
   * 0.34 + 0.66×0.76 = 0.84 of its own brightness, plus 3% of stray specular — a
   * uniform 16% darkening of the entire spread, measured on the first lit shots against
   * the unlit ones. §7 requires a resting page to be the same pixels as the DOM page it
   * stands in for, and §11 requires no flash at any commit; a sixth of the brightness is
   * neither.
   *
   * So everything below is divided through by what a flat page would receive, which
   * makes a flat page exactly its own albedo and leaves the curl to be lit by how much
   * it *differs* from flat. Values above 1 are wanted and correct: paper tilted toward
   * the lamp is genuinely brighter than paper lying under it. */
  const vec3 FLAT = vec3(0.0, 0.0, 1.0);
  float diffuse = max(dot(normal, LIGHT), 0.0);
  float flatLight = AMBIENT + (1.0 - AMBIENT) * max(dot(FLAT, LIGHT), 0.0);
  float light = (AMBIENT + (1.0 - AMBIENT) * diffuse) / flatLight;

  /* — crease occlusion ————————————————————————————————————
   *
   * Both sides of the crease, and both sides matter: a folded sheet shades the page it
   * is lifting off as well as itself. Without this the fold reads as a bend in a lit
   * sheet rather than as a crease, which is the difference between paper and vinyl.
   *
   * Fades with the radius so it is gone at either end of the turn, where the geometry is flat.
   *
   * It says that because it now does it. For a long time it did not: the only radius dependence
   * was the uRadius > 0.0 gate below, so the band ran at full 22% from the first tweened frame to
   * the last, and switched off in one step rather than fading. Two things came of that. At p = 1
   * the crease sits exactly on the spine, so the last frame before every commit painted a
   * full-strength dark band straight down the middle of the book - the black line reported from the
   * editor, visible for a few milliseconds, immediately before the progress bar moved, because the
   * commit is what removed it and what moved the bar. And through the whole turn a band two
   * uAoWidth wide swept across the sheet at constant strength, changing the brightness of far more
   * pixels per frame than the geometry moved.
   *
   * curl is the radius as a fraction of its own peak. uAoWidth and the peak radius are both a fixed
   * fraction of the page width, so their ratio is a compile-time constant and the page size does
   * not need to be a uniform. */
  if (uWrap > 0.5 && uRadius > 0.0) {
    float curl = clamp(uRadius * AO_CURL_PER_WIDTH / uAoWidth, 0.0, 1.0);
    float nearCrease = 1.0 - clamp(abs(vFold.x) / uAoWidth, 0.0, 1.0);
    light *= 1.0 - AO_MAX * curl * nearCrease * nearCrease;
  }

  /* — specular ————————————————————————————————————————————
   *
   * Blinn-Phong, kept quiet. Paper has a sheen, not a highlight. */
  vec3 halfway = normalize(LIGHT + view);
  float spec = pow(max(dot(normal, halfway), 0.0), SPEC_POWER) * SPEC_INTENSITY;
  // Also relative: the sheen a flat page would already have is baked into its own
  // photograph, so only the difference is added. Negative where the sheet has turned
  // away from the light, which is correct — it has less sheen than it did lying flat.
  float flatSpec = pow(max(dot(FLAT, halfway), 0.0), SPEC_POWER) * SPEC_INTENSITY;

  vec3 lit = max(albedo * light + vec3(spec - flatSpec), vec3(0.0));

  /* — show-through ————————————————————————————————————————
   *
   * A leaf ghosts its reverse only when it is genuinely between the reader and the
   * light, which is what makes it read as thin stock rather than as a double exposure.
   * Weighted by how far the sheet has turned away from the light and by how much of it
   * is actually curved — a flat page lying on the stack has a page under it, not
   * behind it, and must not ghost at all. */
  if (uWrap > 0.5) {
    float backlit = clamp(-dot(normal, LIGHT), 0.0, 1.0);
    float curved = sin(clamp(vFold.y, 0.0, 3.14159265));
    float through = SHOWTHROUGH_MAX * backlit * curved * uHasBack * uHasFace;
    lit = mix(lit, reverse.rgb * light, through);
  }

  /* — gutter ——————————————————————————————————————————————
   *
   * Reproducing the stylesheet's numbers, so a page drawn here and a page drawn by the
   * DOM darken toward the spine by the same amount. Reached unconditionally now — there is no
   * mode in which a DOM page underneath is carrying its own. */
  /*
   * Composited, not multiplied.
   *
   * .fb-page::after lays rgb(30 25 18) over the page at an alpha, which is a blend toward
   * that colour and not a scaling toward black. Multiplying is the obvious shortcut and is
   * wrong by the tint's own contribution — small, and exactly the kind of small that §7 is
   * about, because this strip sits next to nothing: the canvas is the only thing drawing a page,
   * so there is no DOM page beside it drawing the real thing.
   */
  float gut = gutter(vUv.x);
  lit = mix(lit, GUTTER_TINT, gut);

  /* — fore-edge rim ——————————————————————————————————————
   *
   * A hair of shadow along the free edges, so the sheet in flight has thickness rather
   * than being a decal. Scaled by how edge-on the surface is, because that is when a
   * real sheet's thickness is visible at all.
   *
   * The spine edge is deliberately excluded: a bound leaf has no free edge there, and
   * darkening it puts a line down the middle of the book. The resting stack keeps
   * using .fb-edges — that is a solved and cheap DOM element and there is no reason to
   * draw a stack of paper in WebGL. */
  if (uWrap > 0.5) {
    // Distance to each of the four edges, with the bound one pushed out of reach.
    vec2 across = vUv * uPage;
    vec2 back = (1.0 - vUv) * uPage;
    float toLeft = uSpine < 0.0 ? 1e6 : across.x;
    float toRight = uSpine > 0.0 ? 1e6 : back.x;
    float freeEdge = min(min(toLeft, toRight), min(across.y, back.y));
    float rim = 1.0 - clamp(freeEdge / RIM_WIDTH, 0.0, 1.0);
    /*
     * Widest where the sheet is edge-on, which is where a real sheet's thickness is
     * visible at all — and zero where it faces the reader.
     *
     * §4 asks for this to scale with abs(dot(N, V)); it is written as 1 − abs(dot(N, V))
     * here, deliberately. The other way round puts the rim at full width on a page lying
     * flat, which is both backwards physically and a 2px dark border around every
     * resting page — so it would break the pixel identity §7 and §11 depend on, at both
     * ends of every turn, on the page that has just landed.
     */
    lit *= 1.0 - RIM_DARKEN * rim * (1.0 - abs(dot(normal, view)));
  }

  /* — cast shadow ————————————————————————————————————————— */
  lit *= 1.0 - shadowed();

  if (uDebug == 1) {
    // Unshaded, so a coordinate encoded in the texture survives the trip.
    fragColour = vec4(toSrgb(albedo), 1.0);
    return;
  }
  if (uDebug == 2) {
    // Raw, not encoded: this is a direction, not a colour, and running it through the
    // transfer function would only have to be undone on the way out.
    fragColour = vec4(normal * 0.5 + 0.5, 1.0);
    return;
  }

  // Premultiplied, matching the context's premultipliedAlpha: true. A page is opaque
  // so this is the identity today, and it stops being the identity the moment anything
  // draws a soft edge — the fore-edge rim, or a leaf fading in.
  fragColour = vec4(toSrgb(lit) * alpha, alpha);
}
`;
