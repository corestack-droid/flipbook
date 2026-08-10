import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
// @ts-expect-error — plain ESM with no declarations; it is build tooling, not shipped code.
import { minifyGlsl, stripGlsl } from "../strip-glsl.mjs";
import { LEAF_FRAG } from "./shaders/leaf.frag.js";
import { LEAF_VERT } from "./shaders/leaf.vert.js";
import { WRAP_GLSL } from "./shaders/wrap.glsl.js";

/**
 * The GLSL strip runs on every build, between the source and the reader.
 *
 * It is the one transform in this package that can break a shader without anything
 * noticing: a botched strip produces a program that fails to compile, `create()` catches
 * everything and returns null, and with no flat fold left the viewer has no fold at all. On
 * every machine, with nothing in the console. So the parts of it that can be checked
 * without a GL context are checked here, and `curl-probe.mjs` covers the rest by bundling
 * through the same plugin and diffing the result against the DOM page.
 */
describe("minifyGlsl", () => {
  it("removes comments and keeps the code", () => {
    const source = [
      "#version 300 es",
      "/* a block",
      "   over lines */",
      "void main() {",
      "  float a = 1.0; // trailing",
      "",
      "  gl_Position = vec4(a);",
      "}",
    ].join("\n");
    strictEqual(
      minifyGlsl(source),
      "#version 300 es\nvoid main() {\nfloat a = 1.0;\ngl_Position = vec4(a);\n}",
    );
  });

  it("keeps the version directive on its own line", () => {
    // GLSL ES requires it first, and joining everything onto one line would break every
    // shader in the package at once.
    const out = minifyGlsl("#version 300 es\n// note\nvoid main() {}");
    ok(out.startsWith("#version 300 es\n"), out);
  });

  it("leaves division alone", () => {
    // The obvious way to strip line comments also eats `a / b` if it is careless about
    // needing two slashes.
    strictEqual(minifyGlsl("float a = x / y;"), "float a = x / y;");
    strictEqual(minifyGlsl("float a = x / y; // why"), "float a = x / y;");
  });

  it("keeps newlines, so a compile error still names a line", () => {
    const out = minifyGlsl("#version 300 es\nvoid main() {\nint a;\nint b;\n}");
    strictEqual(out.split("\n").length, 5);
  });
});

describe("stripGlsl", () => {
  it("rewrites the shader body and nothing else", () => {
    const source = [
      '/** A TypeScript comment mentioning http://example.com — untouched. */',
      "export const X = /* glsl */ `#version 300 es",
      "// gone",
      "void main() {}",
      "`;",
      'export const NOTE = "// this is a string, not a comment";',
    ].join("\n");
    const out = stripGlsl(source);
    ok(out.includes("http://example.com"), "a TypeScript comment was rewritten");
    ok(out.includes('"// this is a string, not a comment"'), "a string literal was rewritten");
    ok(!out.includes("// gone"), "the GLSL comment survived");
    ok(out.includes("void main() {}"));
  });

  it("preserves interpolations, so the constants stay the ones light.ts exports", () => {
    // The lighting constants are interpolated in precisely so that `curl-mirror.mjs` can
    // check the shader against them. A strip that ate an interpolation would leave the
    // shader compiling and shading against something else.
    const out = stripGlsl("export const X = /* glsl */ `const float A = ${f(0.34)};\n`;");
    ok(out.includes("${f(0.34)}"), out);
  });

  it("survives a file with no shader in it", () => {
    const source = "export const A = 1;\n";
    strictEqual(stripGlsl(source), source);
  });

  it("makes every real shader materially smaller without losing its code", () => {
    for (const [name, source] of Object.entries({ LEAF_FRAG, LEAF_VERT, WRAP_GLSL })) {
      const out = minifyGlsl(source);
      ok(out.length < source.length * 0.8, `${name}: barely shrank`);
      // The tokens that must survive, one per thing the shader is for.
      for (const token of ["void main()", "wrapPage("]) {
        if (source.includes(token)) ok(out.includes(token), `${name}: lost ${token}`);
      }
      strictEqual(
        out.split("{").length - 1,
        source.split("{").length - 1,
        `${name}: braces changed, so a brace was inside a comment`,
      );
    }
  });
});
