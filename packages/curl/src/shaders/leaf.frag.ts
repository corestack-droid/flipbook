import { R_MAX_FRACTION } from "../wrap.js";
import { MESH_COLS } from "../mesh.js";
import {
  AMBIENT,
  AO_MAX,
  AO_WIDTH_FRACTION,
  FLAP_RIDGE,
  FLAP_SHADE,
  FLAP_SLOPE_MAX,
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
/* Grid cells across a page, so a barrel can be measured against the mesh drawing it. */
const float MESH_CELLS = ${f(MESH_COLS)};
const float SHOWTHROUGH_MAX = ${f(SHOWTHROUGH_MAX)};
const float RIM_WIDTH = ${f(RIM_WIDTH)};
const float RIM_DARKEN = ${f(RIM_DARKEN)};
const float GUTTER_STRENGTH = ${f(GUTTER_STRENGTH)};
const float GUTTER_MID = ${f(GUTTER_MID)};
const float GUTTER_MID_AT = ${f(GUTTER_MID_AT)};
const float GUTTER_END_AT = ${f(GUTTER_END_AT)};
const vec3 GUTTER_TINT = vec3(${f(toLinear(GUTTER_TINT.r))}, ${f(toLinear(GUTTER_TINT.g))}, ${f(toLinear(GUTTER_TINT.b))});
const float SHADOW_STRENGTH = ${f(SHADOW_STRENGTH)};
const float FLAP_SLOPE_MAX = ${f(FLAP_SLOPE_MAX)};
const float FLAP_RIDGE = ${f(FLAP_RIDGE)};
const float FLAP_SHADE = ${f(FLAP_SHADE)};
/* The same π wrap.glsl folds around, because the flap's shading is measured from where the
   barrel ends and that is exactly πR of arc from the crease. A shading term that used a
   shorter π than the deformation would leave a hairline of unshaded paper at the crest. */
const float PI = 3.141592653589793;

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
/**
 * 1 for a hard cover, which hinges about the spine rather than curling.
 *
 * Declared here as well as in the vertex shader because two of the shading terms below
 * describe a *curled* sheet and are wrong on a board — see their own gates. Same uniform,
 * same location; the renderer binds it once.
 */
uniform float uHard;
/** Curl radius this frame, so shading can fade out as the sheet flattens. */
uniform float uRadius;
/**
 * The crease, as (n.x, n.y, d) — the same line the vertex shader folds around.
 *
 * Declared in both stages, which is one uniform and one location: getUniformLocation answers for
 * the linked program, not for a stage. The fragment shader needs n because the flap's shading is
 * a slope *along the fold's normal* and there is no varying that carries a direction — vNormal on
 * the flap is the constant the whole of the block below exists to make up for.
 */
uniform vec3 uCrease;

/**
 * Which edge of this page is the spine, for the gutter: -1 left, +1 right, 0 none.
 *
 * The leaf used to get 0, on the reasoning that its gutter would have to travel with the sheet
 * and arrive exactly on the landed page's own. It does arrive exactly — the gutter is a function
 * of the page's own u, and u = 0 is the spine edge on both faces — and leaving it off meant a turn
 * dropped the page's valley on its first frame and gained it back on the commit, 20 levels each
 * time beside the spine. See uLeafGutter.
 */
uniform float uGutter;

/**
 * The leaf's gutter at each end of its turn: (where it starts, where it lands), each 0 or 1.
 *
 * The part still lying where it started (s ≤ 0) keeps the valley the resting page had; the part
 * that has gone over takes the landed page's valley in as the barrel flattens out, so the last
 * frames before a commit already look like the frame after it. Zero for a side whose resting
 * spread has no gutter — a cover, or the back page.
 */
uniform vec2 uLeafGutter;

/**
 * Which edge of the leaf is bound: -1 for u=0, +1 for u=1, 0 for neither.
 *
 * The fore-edge rim skips it. A bound leaf has no free edge at the spine, and darkening
 * it draws a line down the middle of the book.
 */
uniform float uSpine;

/**
 * How strongly the cast shadow lands, 0 to 1: 0 when theme.pageShadow is off (§5) or no map is
 * live. Below 1 at either end of a soft turn — the renderer fades it with the same test that fades
 * an unresolved barrel's shading, because a curl a couple of pixels high beside the spine threw a
 * hard contact shadow onto the page next to it (18 levels, measured) right up to the commit, and
 * the commit removed it in one frame.
 */
uniform float uHasShadow;
/**
 * Draw the leaf's shadow on the desk, and nothing else.
 *
 * A spread whose other half has no page — the cover, and the back of every book — has
 * nothing under the lifting sheet but the surface the book is lying on. Drawing that half
 * as a page paints a blank white slab beside the cover; drawing nothing at all leaves the
 * desk lit, so a cover opens onto a patch *brighter* than the paper beside it, which is
 * the opposite of what a lifted cover does to a table. This pass draws the one thing that
 * is really there: the shadow.
 */
uniform float uDeskOnly;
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
  if (uHasShadow <= 0.0) return 0.0;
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
  return texture(uShadow, vPos.xy / uFrame).r * SHADOW_STRENGTH * uHasShadow;
}

void main() {
  /*
   * The desk under an empty half, before anything about pages is computed.
   *
   * Black at the shadow's own strength, premultiplied to match the context's blend — so
   * this darkens whatever the stage is showing and leaves it untouched where no shadow
   * falls. It carries no paper, because there is no paper there.
   */
  if (uDeskOnly > 0.5) {
    fragColour = vec4(0.0, 0.0, 0.0, shadowed());
    return;
  }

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

  /* — the lifted flap ————————————————————————————————————
   *
   * Everything below the crest is wrap()'s inverted branch: flat, at z = 2R, normal pinned to
   * (0, 0, -1). Every lighting term in this shader is relative to a flat page facing the reader,
   * so that constant makes all of them cancel *exactly* — light comes out at 1.0, spec at
   * flatSpec, shadowed() returns 0 by design and uGutter is 0 on the leaf. The flap was
   * therefore drawn as bit-for-bit unshaded paper: two 60×60 boxes 130px apart, both mean luma
   * 226.0, sd 0.00, range 0.0. It is the largest area on screen through most of a turn.
   *
   * The geometry is not wrong to be flat. wrap.ts earns the radius-zero identity and the corner
   * landing under the finger by having the flap be exactly the reflection, and both of those are
   * load-bearing. What is wrong is shading it as though the sheet were lying on the desk, because
   * it is not: the crest of the fold is the highest line on the page, at 2R, and the flap runs
   * from there down to a free corner the reader is pinching *at* the desk. It is a ramp.
   *
   * So the ramp is what gets shaded. Three things come out of the same geometry:
   *
   *   surface  the ramp's own normal, which the existing diffuse and specular then light. Nothing
   *            is painted here: the lamp stays where it is in the room and the paper leans through
   *            it, which is the whole argument of the diffuse block below and the reason the DOM
   *            renderer's rotating gloss gradient was thrown away.
   *   sky      the fill light the fold's own ridge takes away, the one derived term that does not
   *            change sign with the direction of the turn.
   *   shade    the reference product's flap gradient, painted, because the two above measure +14
   *            luma levels on a forward turn and that is not a curved sheet. See FLAP_SHADE.
   *
   * All three are zero at the crest and zero at the free edge, so they meet the lit barrel with no
   * step at the tangent line and leave the silhouette its own contrast against the cast shadow. All
   * three scale with R, which is zero at both ends of every turn — so a resting page is still the
   * unfolded page, to the bit, and curl:probe still measures 2 of 255.
   *
   * What none of them is, is a second crease occlusion or a second cast shadow. The crease band
   * below lives within uAoWidth of s = 0 and this starts at s = πR; they overlap only when
   * πR < uAoWidth, which on the fixture is R < 14 — the last 3% of a turn, where both terms are
   * under 5%. shadowed() already declines to shadow the flap at all.
   */
  vec3 surface = normal;
  float sky = 1.0;
  float shade = 0.0;
  /*
   * Not on a hard cover.
   *
   * This block exists because the *mesh* flattens the flap while the sheet it stands for is
   * a ramp — so it reconstructs the curvature the geometry dropped. A board has no curvature
   * to reconstruct: hinge() in wrap.ts gives the true normal of a flat plate, and overwriting
   * it here shaded a board edge-on at phi = PI/2 as though it faced the reader, which is the
   * exact thing the hinge was added to stop. uRadius is still bound on a hard turn, so the
   * radius test alone does not exclude it — roughly 73% of the board took this branch at
   * p = 0.5.
   */
  if (uWrap > 0.5 && uHard < 0.5 && uRadius > 0.0) {
    /*
     * Where this fragment sits along the flap.
     *
     * beyond is the distance past the crest, in design units, and it is also the distance *on
     * screen*: the inverted branch maps material s to crease − n(s − πR), one to one. Zero on
     * the barrel and on the base, which is what keeps this off both.
     *
     * reach is how much page is left between here and the free edge, along the fold's normal —
     * the flap's cross-section does not have one length, it has one per row, and it goes to nothing
     * where the crease leaves the page.
     */
    float beyond = max(vFold.x - PI * uRadius, 0.0);
    vec2 local = vUv * uPage;
    vec2 wall = vec2(
      uCrease.x > 0.0 ? uPage.x - local.x : local.x,
      uCrease.y > 0.0 ? uPage.y - local.y : local.y
    );
    // 1e-4 rather than nothing: a crease exactly parallel to an axis divides by zero, and the
    // other wall is the answer in that case.
    vec2 hit = wall / max(abs(uCrease.xy), vec2(1e-4));
    float reach = min(hit.x, hit.y);
    // Floored at one design unit so the tip of the flap divides by something.
    float span = max(beyond + reach, 1.0);
    float along = beyond / span;

    /*
     * The ramp: 2R of height shed over span as a half-cosine, so dz/ds is πR sin(π·along)
     * over the span. Flat at the crest — which is what a crest *is*, the maximum — and flat again
     * where the corner meets the desk.
     *
     * bend is that slope at its steepest, which is the one number saying how sharply this
     * cross-section of the sheet is folded: 2.02 at p = 0.30 on the fixture, 0.85 at 0.50, 0.42 at
     * 0.70, 0.18 at 0.88, 0.06 at 0.97. Everything below is scaled by it, so the whole block fades
     * in and out with the turn rather than switching on.
     */
    float bend = clamp(PI * uRadius / span, 0.0, FLAP_SLOPE_MAX);
    float slope = bend * sin(PI * along);
    if (beyond > 0.0) {
      /*
       * Downhill, which is −n: the flap descends away from the crest. This is also exactly the
       * barrel's own normal continued past the half turn — θ = π + δ gives (−n sin δ, cos δ)
       * once flipped toward the reader — so the sheet's curvature does not stop at the tangent
       * line, it decays. At slope = 0 this is (0, 0, 1), the flap's flipped normal to the bit.
       */
      surface = normalize(vec3(-uCrease.xy * slope, 1.0));
    }

    /*
     * And the ridge. The crest stands R(1 − cos(π·along)) above this point — the ramp's own
     * height difference — at beyond away, so rise / beyond is the tangent of the elevation it
     * blocks the room at, and sin² of that is the cosine-weighted share of a hemisphere a long
     * ridge takes. Squared through the identity rather than through a trig call.
     */
    float rise = uRadius * (1.0 - cos(PI * along));
    float elevation = rise / max(beyond, 1.0);
    float blocked = elevation * elevation / (1.0 + elevation * elevation);
    sky = 1.0 - FLAP_RIDGE * blocked;

    /*
     * And the painted one, peaked a third of the way across the flap.
     *
     * 6.75·x(1−x)² is the cubic that peaks at exactly 1 at x = 1/3 and is zero at both ends, chosen
     * over a skewed sine because that family has an infinite derivative at the crest and would draw
     * the very line at the tangent that this whole block exists to remove. The peak sits at a third
     * rather than at the crease so the crest keeps being the brightest thing on the sheet — the
     * reference paints a white stop there; here the paper's own albedo is that stop, with the roll's
     * real shading falling away on one side and this on the other.
     */
    shade = FLAP_SHADE * bend * 6.75 * along * (1.0 - along) * (1.0 - along);
  }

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
   * the lamp is genuinely brighter than paper lying under it.
   *
   * sky scales the fill and not the lamp, because a ridge that blocks the room does not block a
   * lamp 49° up: measured across the flap, the fold's own crest never rises above 31° as seen from
   * the sheet behind it, so it takes fill light and nothing else. sky is 1 everywhere but the
   * flap, and a flat page is still exactly its own albedo. */
  const vec3 FLAT = vec3(0.0, 0.0, 1.0);
  float diffuse = max(dot(surface, LIGHT), 0.0);
  float flatLight = AMBIENT + (1.0 - AMBIENT) * max(dot(FLAT, LIGHT), 0.0);
  float light = (AMBIENT * sky + (1.0 - AMBIENT) * diffuse) / flatLight;
  // The flap gradient, on both the lamp and the fill: it stands in for the curvature the mesh
  // drops, and curvature does not care which of the two is reaching the paper. Zero everywhere but
  // the flap.
  light *= 1.0 - shade;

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
   * Blinn-Phong, kept quiet. Paper has a sheen, not a highlight.
   *
   * On the flap this is now the sheen the reference product paints as a white gradient stop at the
   * crease, except that it arrives on its own: the ramp's normal passes through the halfway vector
   * about 12.6° off flat, which on a forward turn is a band a little inside the crest. Measured
   * there at +0.020 in linear light against flatSpec's 0.025, so it lands where the eye expects a
   * rolled edge without anybody choosing where to put it. */
  vec3 halfway = normalize(LIGHT + view);
  float spec = pow(max(dot(surface, halfway), 0.0), SPEC_POWER) * SPEC_INTENSITY;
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
  /* — a barrel the mesh cannot draw is shaded as flat paper —————————————————
   *
   * The grid is MESH_CELLS across a page, and a barrel whose half-circumference (πR) is shorter than
   * a cell has no vertex on it: one triangle spans the whole of it, from a vertex lying flat to one
   * already flipped, and its interpolated normal swings through the horizontal on the way — a strip
   * a cell wide lit like a wall seen edge-on. In a turn's last few per cent the crease sits at the
   * spine with R a couple of design pixels, so that strip was a dark line straight down the middle
   * of the book: 153 against the landed page's 222, measured on the canvas, from about 600ms until
   * the commit at about 900ms took it away — long enough to see since the drift curve, which
   * spends that whole stretch looking landed. The same happens, briefly, as a turn sets off.
   *
   * So the shading is faded toward the flat page's — which this shader's relative lighting makes
   * exactly albedo — as πR falls from two cells to one. Above two cells the barrel is drawn as it
   * always was. */
  float resolved = 1.0;
  if (uWrap > 0.5 && uHard < 0.5) {
    float cell = uPage.x / MESH_CELLS;
    resolved = smoothstep(cell, 2.0 * cell, PI * uRadius);
  }

  // And never on a board: curved is sin(theta), which a hinge drives just as a barrel does,
  // so a backlit cover would ghost its verso through millboard.
  if (uWrap > 0.5 && uHard < 0.5) {
    float backlit = clamp(-dot(surface, LIGHT), 0.0, 1.0);
    float curved = sin(clamp(vFold.y, 0.0, PI));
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
  if (uWrap > 0.5 && uHard < 0.5) lit = mix(albedo, lit, resolved);

  float gut = gutter(vUv.x);
  // On the leaf: the resting page's valley where it still lies, the landed page's as it arrives.
  if (uWrap > 0.5) gut *= vFold.x <= 0.0 ? uLeafGutter.x : uLeafGutter.y * (1.0 - resolved);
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
    lit *= 1.0 - RIM_DARKEN * rim * (1.0 - abs(dot(surface, view)));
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
    //
    // normal and not surface, deliberately. This output exists so curl-mirror.mjs can hold
    // the GLSL deformation to wrap.ts, and wrap.ts has no opinion about the flap's ramp — it
    // returns the geometry's normal, which is what this reports. Reporting the shading normal would
    // make the mirror check fail by the ramp's whole tilt (0.4 against a 0.12 bound) while saying
    // nothing about whether the two copies of the deformation agree, and the check would be the
    // thing that was wrong. The ramp is verified where it belongs: on the pixels, in curl:shots.
    fragColour = vec4(normal * 0.5 + 0.5, 1.0);
    return;
  }

  // Premultiplied, matching the context's premultipliedAlpha: true. A page is opaque
  // so this is the identity today, and it stops being the identity the moment anything
  // draws a soft edge — the fore-edge rim, or a leaf fading in.
  fragColour = vec4(toSrgb(lit) * alpha, alpha);
}
`;
