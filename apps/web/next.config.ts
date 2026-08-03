import type { NextConfig } from "next";

const config: NextConfig = {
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
