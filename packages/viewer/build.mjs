import * as esbuild from "esbuild";
import { stripGlslPlugin } from "@flipbook/curl/strip-glsl.mjs";

/**
 * The viewer ships as one self-contained bundle. It gets iframed into other
 * people's sites, so it must not assume a module loader, a framework, or
 * anything else about the host page (SPEC.md §3).
 */
const options = {
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "iife",
  globalName: "Flipbook",
  target: ["es2020", "safari14"],
  outfile: "dist/flipbook.js",
  minify: true,
  sourcemap: true,
  legalComments: "none",
  loader: { ".css": "css" },
  /*
   * The shaders' comments are string content, so the minifier cannot reach them — measured
   * at 16.1KB, two thirds of the shader source. This drops them on the way in. It adds no
   * loader and no file type: see the note at the top of strip-glsl.mjs.
   */
  plugins: [stripGlslPlugin],
  logLevel: "info",
};

if (process.argv.includes("--watch")) {
  const context = await esbuild.context(options);
  await context.watch();
} else {
  const result = await esbuild.build({ ...options, metafile: true });
  const [output] = Object.entries(result.metafile.outputs).filter(([f]) =>
    f.endsWith(".js"),
  );
  console.log(`  bundle ${(output[1].bytes / 1024).toFixed(1)}KB`);
}
