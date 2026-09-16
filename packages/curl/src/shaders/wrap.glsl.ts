import { glslFloat } from "../light.js";
import { HINGE_LIFT } from "../wrap.js";

/**
 * The curl deformation in GLSL — the one copy of it.
 *
 * **Mirror of `wrap()` in `wrap.ts`.** Every line below has a counterpart there, in
 * the same order, with the same branch conditions. This cannot be property-tested —
 * there is no GL context in `node --test` — so it borrows `wrap.test.ts`'s tests by
 * being the same function written twice, and `scripts/curl-mirror.mjs` measures that
 * the two have not come apart. Change one and change the other, in the same commit.
 *
 * Included by both `leaf.vert.ts` and `shadow.vert.ts`. Those two differ only in where
 * they project the result: a caster that curls differently from the sheet it belongs
 * to would cast the shadow of some other page.
 */
export const WRAP_GLSL = /* glsl */ `
const float WRAP_PI = 3.141592653589793;

struct Wrapped {
  vec3 pos;
  vec3 normal;
  float s;        // signed distance from the crease; > 0 is the flap
  float theta;    // 0 flat, PI/2 upright, PI fully turned over
};

/**
 * Wrap a point of the flat page around the crease.
 *
 * crease is (n.x, n.y, d) for the line n·X = d. wrap is 1 for the turning leaf and 0
 * for a page lying flat — not "wrapped with radius zero", which is the reflection and
 * a different thing.
 */
Wrapped wrapPage(vec2 local, vec3 crease, float radius, float wrap) {
  Wrapped out_;

  if (wrap < 0.5) {
    out_.pos = vec3(local, 0.0);
    out_.normal = vec3(0.0, 0.0, 1.0);
    out_.s = 0.0;
    out_.theta = 0.0;
    return out_;
  }

  vec2 n = crease.xy;
  float s = dot(local, n) - crease.z;
  float halfTurn = WRAP_PI * radius;
  out_.s = s;
  out_.theta = 0.0;

  if (s <= 0.0) {
    // The part of the turning sheet still lying flat.
    out_.pos = vec3(local, 0.0);
    out_.normal = vec3(0.0, 0.0, 1.0);
  } else if (s >= halfTurn) {
    // Past the half turn: flat again, facing away, two radii off the page. Also the
    // whole flap when radius is 0, where this is exactly the reflection
    // X ↦ X − 2(n·X − d)n that the DOM renderer writes as a CSS matrix.
    out_.pos = vec3(local - n * (2.0 * s - halfTurn), 2.0 * radius);
    out_.normal = vec3(0.0, 0.0, -1.0);
    out_.theta = WRAP_PI;
  } else {
    // On the barrel. Arc length along n is preserved, so the sheet bends without
    // stretching — which is why the corner ends up short of the pointer.
    float theta = s / radius;
    float sn = sin(theta);
    float cs = cos(theta);
    vec2 c = local - n * s;
    out_.pos = vec3(c + n * (radius * sn), radius * (1.0 - cs));
    out_.normal = vec3(-n * sn, cs);
    out_.theta = theta;
  }

  return out_;
}

/**
 * Swing a point of a hard cover rigidly about the spine.
 *
 * **Mirror of hinge() in wrap.ts.** Same obligation as wrapPage above: one
 * function written twice, kept in step by hand, measured by curl-mirror.mjs.
 *
 * A board does not curl, so this shares nothing with the barrel but its output struct.
 * One rotation about the vertical line x = spineX, by phi. Rigid: every point keeps its
 * own distance from the spine, so there is no arc length to conserve and no crease
 * compensation to apply.
 */
Wrapped hingePage(vec2 local, float spineX, float phi, float wrap) {
  Wrapped out_;

  if (wrap < 0.5) {
    out_.pos = vec3(local, 0.0);
    out_.normal = vec3(0.0, 0.0, 1.0);
    out_.s = 0.0;
    out_.theta = 0.0;
    return out_;
  }

  float dx = local.x - spineX;
  // |dx|, not dx: a cover on either side of the spine lifts toward the reader.
  float reach = abs(dx);
  float sgn = dx >= 0.0 ? 1.0 : -1.0;
  float sn = sin(phi);
  float cs = cos(phi);
  // Proportional to the distance from the spine, which is what keeps the board flat.
  // HINGE_LIFT compresses it into the same depth the barrel reaches — a true rotation
  // puts a landscape cover through the camera. See HINGE_LIFT in wrap.ts.
  float lift = ${glslFloat(HINGE_LIFT)} * reach * sn;

  out_.pos = vec3(spineX + dx * cs, local.y, lift);
  // Perpendicular to the compressed plane, not the true rotation's — the shading reads
  // this, so it has to describe the surface actually drawn.
  out_.normal = normalize(vec3(-sgn * ${glslFloat(HINGE_LIFT)} * sn, 0.0, cs));
  // No crease, so the distance from the spine stands in — it is what the gutter
  // occlusion term wants for an opening board.
  out_.s = reach;
  out_.theta = phi;

  return out_;
}
`;
