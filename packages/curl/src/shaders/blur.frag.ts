import { LIGHT_DIR, glslFloat as f } from "../light.js";

/**
 * Turns the shadow depth map into the soft visibility map the main pass samples.
 *
 * Two modes in one program, because they share the whole of their plumbing and the
 * only thing that differs is what they read:
 *
 *   BUILD  For every point of the *page plane*, project into light space, compare
 *          against the caster's depth with 3×3 PCF, and write how occluded it is —
 *          plus how far above the page the thing casting it is.
 *   BLUR   Separable Gaussian over that, with a radius that grows with the gap.
 *
 * Building in frame space rather than in light space is what keeps this simple: the
 * receiver is always the flat page, so the map is a plain top-down image of the shadow
 * and the main pass samples it with the fragment's own frame position. Blurring in
 * light space instead would smear the penumbra along a diagonal and need a second
 * change of basis to sample.
 *
 * **The radius varies per texel, so the blur is only approximately separable.** A
 * genuinely separable variable-radius blur does not exist; two passes with a per-texel
 * radius leaves a slight cross-shaped bias where the radius changes fastest. On a soft
 * contact shadow under a curling page that is invisible, and it buys the effect that
 * actually sells the curl — a shadow that is tight where the sheet touches the page and
 * broad where it lifts away. A fixed-radius blur cannot do that at any quality, and
 * doing it exactly means a two-dimensional kernel per texel, which is the one thing in
 * this renderer that would genuinely cost frames.
 */
export const BLUR_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2D;

const vec3 LIGHT = normalize(vec3(${f(LIGHT_DIR.x)}, ${f(LIGHT_DIR.y)}, ${f(LIGHT_DIR.z)}));

in vec2 vUv;

/** 0 builds the map from the depth texture; 1 blurs an already-built one. */
uniform int uMode;

/* build */
uniform sampler2D uDepth;
uniform mat4 uLight;         // frame space → light clip space
uniform vec2 uFrame;
uniform vec2 uDepthTexel;    // 1 / shadow map size
uniform float uBias;         // in light-clip depth units
uniform float uDepthSpan;    // design units across the light-space depth range
uniform float uMaxGap;       // the gap that counts as fully-lifted, design units

/* blur */
uniform sampler2D uSource;
uniform vec2 uStep;          // one texel along the axis being blurred
uniform float uRadius;       // widest radius, in texels

out vec2 fragOut;

void main() {
  if (uMode == 0) {
    // The point of the page plane this texel stands for.
    vec4 clip = uLight * vec4(vUv * uFrame, 0.0, 1.0);
    vec3 light = clip.xyz / clip.w;
    vec2 uv = light.xy * 0.5 + 0.5;
    float receiver = light.z * 0.5 + 0.5;

    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      fragOut = vec2(0.0, 0.0);
      return;
    }

    /*
     * 3×3 PCF, and a slope-scaled bias.
     *
     * The receiver is always the flat page, so its normal is known and the slope term
     * is a constant for the whole map — which is why it is folded into uBias rather
     * than computed here. Without it the page shadows itself in a moiré of stipple,
     * the classic result of comparing a depth against its own quantisation.
     */
    float occluded = 0.0;
    float nearest = 1.0;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        float caster = texture(uDepth, uv + vec2(x, y) * uDepthTexel).r;
        occluded += caster + uBias < receiver ? 1.0 : 0.0;
        nearest = min(nearest, caster);
      }
    }
    occluded /= 9.0;

    /*
     * How far above the page the caster is, for contact hardening.
     *
     * Measured along the light ray and then resolved onto the page's normal, which is
     * what "height above the page" means and what decides how broad a real penumbra
     * gets. A sheet touching the page throws a hard edge; one lifted 50 units throws a
     * soft one, and the eye reads the difference as contact.
     */
    float gap = max(0.0, receiver - nearest) * uDepthSpan * abs(LIGHT.z);
    fragOut = vec2(occluded, clamp(gap / uMaxGap, 0.0, 1.0));
    return;
  }

  /*
   * Gaussian, nine taps, radius scaled by the gap this texel already recorded.
   *
   * The gap channel is carried through unblurred — it is not an image, it is the
   * parameter the blur is reading, and smearing it would make the penumbra's width
   * depend on its neighbours' heights rather than its own.
   */
  vec2 centre = texture(uSource, vUv).rg;

  /*
   * The five taps are spaced in texels, and the spacing is capped — which is the whole fix.
   *
   * These weights are the standard nine-tap Gaussian, and a Gaussian's weights only describe a
   * Gaussian if its samples are close enough together to resolve one. They used to be applied at
   * 0.6 * radius * i, and with uRadius at 12 that put the lobes at 0, 7.2, 14.4, 21.6 and 28.8
   * texels with *nothing sampled in between*: not a blur but a five-tooth comb, 25-tooth after the
   * second pass. Two things followed. The comb aliased the moving source — the shadow translates
   * about 12 texels a frame at mid-turn, between one tooth and two — so the sum at a fixed output
   * texel jumped rather than slid, across the whole penumbra rather than only where the silhouette
   * moved. And the spacing was read per-texel from the *unblurred* 8-bit gap channel, which flips
   * between no-caster and fully-lifted along the shadow's edge, so the tooth spacing itself
   * flickered twelvefold from frame to frame.
   *
   * MAX_TAP_STEP is the cap, and 1.5 texels is not a taste: bilinear sampling averages the two
   * texels either side of a fetch, so taps 1.5 apart leave at most half a texel unsampled and the
   * kernel is continuous. At 2 they are not, and the teeth come back.
   *
   * The cost is stated plainly: five taps, two passes and continuity together cannot reach the
   * 26-design-unit penumbra the note in shadow.ts used to predict. Two passes of a sigma-1.5
   * kernel at 1.5-texel spacing give sigma 3.2 texels, about 14 design units of falloff — narrower
   * than intended, and smooth. A wider *and* smooth penumbra needs more taps or a half-resolution
   * pass, which is a bigger change than a defect fix; a wider and combed one is what was there.
   *
   * Contact hardening survives, and is the reason the spacing is still driven per-texel: the gap
   * scales the step from a quarter of a texel where the paper touches down to the full 1.5 where it
   * is lifted clear. What changed is that every setting in that range is now a continuous kernel, so
   * the gap varying frame to frame varies the shadow's *width* — which is what hardening is — rather
   * than moving teeth about.
   */
  const float MAX_TAP_STEP = 1.5;
  float step = clamp(uRadius * centre.g, 1.0, 4.0 * MAX_TAP_STEP) * 0.25;

  const float W0 = 0.2270270270;
  const float W1 = 0.1945945946;
  const float W2 = 0.1216216216;
  const float W3 = 0.0540540541;
  const float W4 = 0.0162162162;

  float sum = centre.r * W0;
  for (int i = 1; i <= 4; i++) {
    vec2 offset = uStep * step * float(i);
    float weight = i == 1 ? W1 : i == 2 ? W2 : i == 3 ? W3 : W4;
    sum += texture(uSource, vUv + offset).r * weight;
    sum += texture(uSource, vUv - offset).r * weight;
  }

  fragOut = vec2(sum, centre.g);
}
`;

/**
 * The full-frame quad both blur modes draw.
 *
 * Its own two triangles rather than the page mesh: the mesh is 8192 of them, and
 * running that three times per frame to cover a rectangle is work for nothing.
 */
export const BLUR_VERT = /* glsl */ `#version 300 es

in vec2 aQuad;              // [0,1]²
out vec2 vUv;

void main() {
  vUv = aQuad;
  gl_Position = vec4(aQuad * 2.0 - 1.0, 0.0, 1.0);
}
`;
