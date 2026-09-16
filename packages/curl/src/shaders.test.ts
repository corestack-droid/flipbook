import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { LEAF_FRAG } from "./shaders/leaf.frag.js";
import { LEAF_VERT } from "./shaders/leaf.vert.js";
import { SHADOW_VERT } from "./shaders/shadow.vert.js";
import { SHADOW_FRAG } from "./shaders/shadow.frag.js";
import { BLUR_FRAG, BLUR_VERT } from "./shaders/blur.frag.js";
import { WRAP_GLSL } from "./shaders/wrap.glsl.js";
import { CurlRenderer, LEAF_UNIFORM_NAMES } from "./renderer.js";
import { buildMesh, MESH_COLS, MESH_ROWS } from "./mesh.js";
import { AMBIENT, LIGHT_DIR, SPEC_POWER, glslFloat } from "./light.js";
import { HINGE_LIFT } from "./wrap.js";

/** Every complete program source. `WRAP_GLSL` is an include and is checked apart. */
const SOURCES = { LEAF_VERT, LEAF_FRAG, SHADOW_VERT, SHADOW_FRAG, BLUR_VERT, BLUR_FRAG };

describe("shader sources", () => {
  /*
   * Shaders live in `.ts` files as template strings because the viewer ships as one
   * self-contained esbuild IIFE and must not grow a loader (SPEC.md §3). The cost of
   * that is a class of bug with no compiler behind it: a stray backtick in a comment
   * ends the string, and what is left is still valid TypeScript. It happened once
   * while this file was being written, which is why this file exists.
   *
   * A truncated shader does not throw at build time. It throws at `create()`, which
   * catches everything and returns null, and with the 2D fold gone that is a book with no fold —
   * so the symptom is the new renderer simply never running, on every machine, with
   * nothing in the console.
   */
  it("are complete rather than truncated by a comment", () => {
    for (const [name, source] of Object.entries(SOURCES)) {
      ok(source.startsWith("#version 300 es"), `${name}: no version directive`);
      ok(source.includes("void main()"), `${name}: no entry point`);
      ok(!source.includes("`"), `${name}: a backtick would have ended the string`);

      const open = source.split("{").length - 1;
      const close = source.split("}").length - 1;
      strictEqual(open, close, `${name}: ${open} { against ${close} }`);
      ok(source.trimEnd().endsWith("}"), `${name}: does not end on a closing brace`);
    }
  });

  it("keeps the shared deformation include intact", () => {
    // Not a program, so no version directive — but the same truncation risk, and it is
    // now the only copy of the deformation in GLSL, included by both vertex shaders.
    ok(!WRAP_GLSL.includes("`"), "a backtick would have ended the string");
    strictEqual(WRAP_GLSL.split("{").length - 1, WRAP_GLSL.split("}").length - 1);
    ok(WRAP_GLSL.includes("Wrapped wrapPage("), "the entry point is gone");
    for (const source of [LEAF_VERT, SHADOW_VERT]) {
      ok(source.includes("wrapPage("), "a vertex shader stopped using the shared wrap");
      ok(source.includes("Wrapped wrapPage("), "the include is missing from a program");
    }
  });

  it("interpolates the lighting constants rather than restating them", () => {
    // The constants live in light.ts because curl-mirror.mjs checks the shader's shading
    // against them from Node. A number typed a second time in GLSL is a number that can
    // disagree with the check that is meant to be verifying it.
    ok(LEAF_FRAG.includes(glslFloat(AMBIENT)), "AMBIENT is not the one from light.ts");
    ok(LEAF_FRAG.includes(glslFloat(SPEC_POWER)), "SPEC_POWER is not the one from light.ts");
    ok(LEAF_FRAG.includes(glslFloat(LIGHT_DIR.x)), "LIGHT_DIR is not the one from light.ts");
    // An integer-valued constant has to reach GLSL with a decimal point or the shader
    // will not compile — and a shader that will not compile falls silently back to the
    // fold at all, on every machine — which is why `warnNoContext` says so in the console.
    strictEqual(glslFloat(24), "24.0");
    strictEqual(glslFloat(0.34), "0.34");
    ok(!/const float \w+ = -?\d+;/.test(LEAF_FRAG), "an integer reached GLSL as a float");
  });

  it("takes the hinge's lift from wrap.ts rather than restating it", () => {
    /*
     * `hingePage` is the second hand-maintained mirror in this package, and HINGE_LIFT is
     * the one number it shares with `hinge()` in wrap.ts. Everything else in that function
     * is structure — sin, cos, a sign, an abs — which `curl-mirror.mjs` measures on a real
     * GPU; a constant typed twice is the part that can drift silently between GPU runs.
     *
     * Both occurrences: the lift and the normal. Interpolating one and typing the other
     * would tilt the shading away from the geometry it is supposed to describe.
     */
    const lift = glslFloat(HINGE_LIFT);
    strictEqual(
      WRAP_GLSL.split(lift).length - 1,
      2,
      `HINGE_LIFT should appear twice in the GLSL as ${lift}`,
    );
    ok(WRAP_GLSL.includes("hingePage"), "the hinge is missing from the shared include");
    // Both vertex shaders must take the branch, or the caster and the sheet disagree about
    // what shape the cover is and the board casts another page's shadow.
    ok(LEAF_VERT.includes("hingePage"), "the leaf pass never hinges");
    ok(SHADOW_VERT.includes("hingePage"), "the shadow caster never hinges");
  });

  it("declares every uniform the renderer binds", () => {
    // `getUniformLocation` returns null for a name that is not declared, and
    // `uniform2f(null, …)` is a legal no-op. So a renamed uniform draws a page with
    // no page size — an empty canvas, and not one error between here and the screen.
    const glsl = `${LEAF_VERT}\n${LEAF_FRAG}`;
    for (const name of LEAF_UNIFORM_NAMES) {
      ok(new RegExp(`uniform\\s+\\w+\\s+${name}\\b`).test(glsl), `${name} is not declared`);
    }
  });

  it("passes the vertex shader's outputs into the fragment shader", () => {
    for (const varying of ["vUv", "vPos", "vNormal"]) {
      ok(new RegExp(`out\\s+\\w+\\s+${varying}\\b`).test(LEAF_VERT), `vert: ${varying}`);
      ok(new RegExp(`in\\s+\\w+\\s+${varying}\\b`).test(LEAF_FRAG), `frag: ${varying}`);
    }
  });

  it("shades against a normal that faces the reader on both sides", () => {
    // §4: two-sided. The reverse of the sheet lit from behind reads as the correct page
    // arriving inexplicably dark, which is subtle enough to ship — so the flip is
    // asserted rather than left to review.
    ok(/gl_FrontFacing \? vNormal : -vNormal/.test(LEAF_FRAG), "the normal is not flipped");
  });

  it("encodes to sRGB exactly once on every path that returns a colour", () => {
    /*
     * §7: the texture fetch decodes, the shading is linear, and there is one encode back.
     * Two encodes double the gamma and none of them washes the page out; both read as the
     * canvas being a different colour from the DOM page it replaces.
     *
     * "Once" is per return path, not per file — the diagnostic outputs added for
     * `curl-mirror.mjs` return early. Of the three appearances: one is the definition, one
     * is the unshaded page (a colour, so encoded), and one is the shaded page. The normal
     * output is deliberately *not* encoded: it is a direction, and running it through a
     * transfer function would only have to be undone on the way out.
     */
    strictEqual(LEAF_FRAG.split("toSrgb(").length - 1, 3);
    ok(/fragColour = vec4\(toSrgb\(lit\) \* alpha, alpha\);/.test(LEAF_FRAG));
    ok(/fragColour = vec4\(normal \* 0\.5 \+ 0\.5, 1\.0\);/.test(LEAF_FRAG));
  });

  it("keeps the diagnostic outputs out of the shipping path", () => {
    // uDebug defaults to 0 in the renderer and nothing in book.ts sets it. The branches
    // are uniform control flow, so they cost nothing per fragment — but they must be
    // branches, not something that leaks into the shaded result.
    for (const level of [1, 2]) {
      ok(new RegExp(`if \\(uDebug == ${level}\\) \\{`).test(LEAF_FRAG), `uDebug ${level}`);
    }
    strictEqual(LEAF_FRAG.split("uDebug").length - 1, 3, "declared once, tested twice");
  });
});

describe("the silent fallback stays audible", () => {
  /*
   * §8's hazard, asserted rather than trusted.
   *
   * `create()` returns null on anything it dislikes and `book.ts` then has no fold to offer,
   * which is correct for a reader and catastrophic for a maintainer: a shader that will not compile
   * turns the whole renderer off on every machine, and every other check in this repo keeps
   * passing. The compile log is the only thread back to the cause, so it must reach the console on
   * the way past. It used to be packed into a thrown Error that `create()` caught and discarded.
   */
  it("reports the reason on the way to returning null", () => {
    const errors: unknown[] = [];
    const warnings: unknown[] = [];
    const realError = console.error;
    const realWarn = console.warn;
    console.error = (...args: unknown[]) => errors.push(args);
    console.warn = (...args: unknown[]) => warnings.push(args);

    try {
      // No canvas API here at all, so `getContext` throws — the earliest failure `create` has.
      const canvas = { getContext: () => { throw new Error("no such thing"); } };
      strictEqual(
        CurlRenderer.create({
          canvas: canvas as unknown as HTMLCanvasElement,
          size: { w: 560, h: 792 },
        }),
        null,
        "create() must return null rather than throw",
      );
    } finally {
      console.error = realError;
      console.warn = realWarn;
    }

    strictEqual(
      errors.length + warnings.length > 0,
      true,
      "the fallback was taken without saying why",
    );
  });

  it("carries the driver's own compile log all the way to the console", () => {
    /*
     * Driven through `create()` against a stub context that fails compilation, because the claim is
     * end-to-end: the driver's log has to survive the throw, the catch, and the fallback, and land
     * somewhere a person will see it. An earlier version of this test asserted a string literal
     * declared in the test file, which proved only that the test file could hold a string.
     */
    const LOG = "ERROR: 0:42: 'vFold' : undeclared identifier";
    const gl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      createProgram: () => ({}),
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => false,
      getShaderInfoLog: () => LOG,
      deleteShader: () => {},
    };

    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      strictEqual(
        CurlRenderer.create({
          canvas: { getContext: () => gl } as unknown as HTMLCanvasElement,
          size: { w: 560, h: 792 },
        }),
        null,
      );
    } finally {
      console.error = realError;
    }

    const said = errors.join("\n");
    ok(said.includes(LOG), `the driver's log never reached the console:\n${said}`);
    ok(
      said.includes("could not start"),
      "the console did not say the curl had been given up on",
    );
  });
});

describe("mesh", () => {
  it("covers the page exactly once, corner to corner", () => {
    const mesh = buildMesh();
    const across = MESH_COLS + 1;
    strictEqual(mesh.grid.length, across * (MESH_ROWS + 1) * 2);
    strictEqual(mesh.count, MESH_COLS * MESH_ROWS * 6);

    // The four corners must be the page's four corners, or the sheet is inset and
    // the pixel-identity diff can never come out clean.
    strictEqual(mesh.grid[0], 0);
    strictEqual(mesh.grid[1], 0);
    strictEqual(mesh.grid[(across - 1) * 2], 1);
    strictEqual(mesh.grid[mesh.grid.length - 2], 1);
    strictEqual(mesh.grid[mesh.grid.length - 1], 1);
  });

  it("stays inside a 16-bit index", () => {
    const mesh = buildMesh();
    let highest = 0;
    for (const i of mesh.index) highest = Math.max(highest, i);
    ok(highest < 65536, `index reaches ${highest}`);
    strictEqual(highest, (MESH_COLS + 1) * (MESH_ROWS + 1) - 1);
  });

  it("winds every triangle the same way", () => {
    // `gl_FrontFacing` selects which side of the leaf a fragment is on, and so which
    // page it shows. One flipped triangle is one patch of the sheet showing the
    // reverse page, lit from the wrong side.
    const mesh = buildMesh(8, 8);
    for (let t = 0; t < mesh.count; t += 3) {
      const a = corner(mesh.grid, mesh.index[t]);
      const b = corner(mesh.grid, mesh.index[t + 1]);
      const c = corner(mesh.grid, mesh.index[t + 2]);
      const cross = (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u);
      ok(cross < 0, `triangle ${t / 3} winds the other way (${cross})`);
    }
  });
});

function corner(grid: Float32Array, index: number) {
  return { u: grid[index * 2], v: grid[index * 2 + 1] };
}
