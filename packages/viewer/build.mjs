import * as esbuild from "esbuild";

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
