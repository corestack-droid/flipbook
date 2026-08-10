/**
 * Strip comments and indentation out of the GLSL, at build time.
 *
 * The shaders are heavily commented, in the same voice as the rest of the repo and for the
 * same reason — the reflection identity, the depth test, the sRGB round trip and the
 * relative-lighting normalisation all needed a paragraph each, and each of those paragraphs
 * belongs against the line it explains. But a GLSL comment lives inside a template literal,
 * which makes it string content: esbuild's minifier cannot touch it, and every byte ships.
 * Measured at 16.1KB of the curl's first 40.9KB, or two thirds of the shader source.
 *
 * So the comments are removed from the string on the way into the bundle. The source keeps
 * them; the reader does not download them.
 *
 * **Not a loader.** WEBGL_CURL.md §2 is explicit that the shaders stay as `.ts` template
 * strings and the viewer stays one self-contained IIFE with only a `.css` loader (SPEC.md
 * §3), and this changes neither: no new file type, no module system on the page, the same
 * single bundle. It rewrites the contents of `.ts` files esbuild was already going to read.
 *
 * Used by `packages/viewer/build.mjs` and by `scripts/curl-harness.mjs`, from here, so that
 * what the harness verifies is what ships. Verifying the commented shaders and shipping the
 * stripped ones would make every check in the suite a check of something else.
 *
 * The transform is confined to the tagged template literals, found by the GLSL_MARKER
 * below. GLSL has no string literals, so a comment opener inside one can only ever be a
 * comment — but the surrounding TypeScript does have strings, and a regex let loose on a
 * whole file would eventually meet a slash-slash inside one.
 *
 * (Written without spelling that marker out anywhere in a block comment, because doing so
 * closes the comment. This file's first version did exactly that and would not parse.)
 */
import { readFile } from "node:fs/promises";

/** What tags a template literal as GLSL. Assembled, so it never appears as itself. */
const GLSL_MARKER = `/${"*"} glsl ${"*"}/ \``;

/** Everything esbuild needs to apply the strip. */
export const stripGlslPlugin = {
  name: "strip-glsl",
  setup(build) {
    build.onLoad({ filter: /curl[/\\]src[/\\]shaders[/\\].+\.ts$/ }, async (args) => ({
      contents: stripGlsl(await readFile(args.path, "utf8")),
      loader: "ts",
    }));
  },
};

/**
 * Rewrite every GLSL template literal in a TypeScript source, leaving the rest alone.
 *
 * Interpolations survive untouched: `${f(AMBIENT)}` is resolved at run time, so the constant
 * it carries is still the one `light.ts` exports and still the one `curl-mirror.mjs` checks
 * the shader against.
 */
export function stripGlsl(source) {
  const marker = GLSL_MARKER;
  let out = "";
  let at = 0;

  for (;;) {
    const start = source.indexOf(marker, at);
    if (start === -1) {
      out += source.slice(at);
      return out;
    }
    const bodyStart = start + marker.length;
    const end = source.indexOf("`", bodyStart);
    if (end === -1) {
      out += source.slice(at);
      return out;
    }
    out += source.slice(at, bodyStart) + minifyGlsl(source.slice(bodyStart, end));
    at = end;
  }
}

/**
 * The GLSL minifier. Comments out, leading whitespace out, blank lines out.
 *
 * Newlines are kept. GLSL ES needs the `#version` directive on its own line, and a
 * preprocessor error that reports a line number is worth much more than the few bytes
 * joining everything onto one line would save.
 */
export function minifyGlsl(body) {
  return body
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}
