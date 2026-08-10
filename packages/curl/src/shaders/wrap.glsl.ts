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
`;
