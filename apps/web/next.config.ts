import type { NextConfig } from "next";

const config: NextConfig = {
  /**
   * Where the compiled app goes, overridable so a production build and a running dev
   * server cannot share it.
   *
   * They shared `.next` by default, and a `npm run build` alongside a live `npm run local`
   * replaced the chunks the dev server was still serving — the dev process then died on
   * `Cannot find module './vendor-chunks/drizzle-orm.js'`, which reads like a dependency
   * problem and is not one. Since smoothness has to be measured on a production build and
   * features are developed on the dev server, wanting both at once is the normal case, not
   * an unusual one.
   */
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // Workspace packages ship TypeScript source rather than built JS, so Next
  // compiles them alongside the app.
  transpilePackages: ["@flipbook/core", "@flipbook/db", "@flipbook/fold"],
  // PGlite ships WebAssembly and must not be bundled.
  serverExternalPackages: ["@electric-sql/pglite"],
  experimental: {
    // Uploads are whole PDFs; the 1MB default rejects almost every real one.
    serverActions: { bodySizeLimit: "128mb" },
  },
  /**
   * Our packages follow the TypeScript convention of importing `./foo.js` for
   * `./foo.ts`. Node resolves that natively; webpack does not, and fails
   * loudest on dynamic imports. Teach the resolver the mapping once here rather
   * than contorting every import site.
   */
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    };
    return config;
  },
};

export default config;
