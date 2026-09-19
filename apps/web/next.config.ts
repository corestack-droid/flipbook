import type { NextConfig } from "next";

/**
 * Origins an authored overlay may embed.
 *
 * `packages/core/src/embed.ts` normalises every URL a reader pastes into one of these two
 * players, so the CSP allow-list is derived from the same two facts rather than being a
 * second opinion about them. Anything else an owner pastes already fails to become an embed.
 */
const PLAYERS = ["https://www.youtube.com", "https://player.vimeo.com"];

/**
 * Where page images, audio and video actually come from.
 *
 * Same-origin `/assets/*` with the filesystem driver and with private R2; the bucket's own
 * hostname when `R2_PUBLIC_URL` is set and `R2_PRIVATE` is not. Read at build time because
 * that is when the header value is baked — which means **changing either of those requires a
 * rebuild**, not just a restart.
 */
const ASSET_ORIGIN = (() => {
  /*
   * With `R2_PRIVATE` the bucket serves nobody: assets come from this app's own
   * `/assets` route, which is what lets a password gate them. Naming the bucket
   * in the CSP anyway would leave the policy permitting an origin the product has
   * deliberately stopped using — and `R2_PUBLIC_URL` is often still set from
   * before the switch, so this reads the mode rather than the leftover.
   */
  const private_ = ["1", "true", "yes", "on"].includes(
    (process.env.R2_PRIVATE ?? "").trim().toLowerCase(),
  );
  const url = private_ ? null : process.env.R2_PUBLIC_URL;
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
})();

/**
 * The Content-Security-Policy, and an honest note about its one weakness.
 *
 * `script-src` carries `'unsafe-inline'`, which is a real hole and is here because Next's
 * App Router injects inline hydration scripts. Closing it properly means generating a nonce
 * per request, which needs a `middleware.ts` that rewrites the header on every response —
 * worth doing, and a bigger change than adding headers. Everything else is tightened rather
 * than left open, and several of these block real attacks on their own:
 *
 *   object-src 'none'    no Flash/PDF plugin embedding
 *   base-uri 'self'      an injected <base> cannot re-point every relative URL
 *   form-action 'self'   an injected form cannot post credentials off-origin
 *
 * `blob:` appears under `worker-src` and `img-src` for the vector zoom path: PDF.js starts
 * its worker from a blob URL and renders into a canvas that is read back the same way.
 * `data:` is for the LQIP placeholders, which are inlined into the manifest as data URIs.
 */
function csp(frameAncestors: string): string {
  const assets = ASSET_ORIGIN ? ` ${ASSET_ORIGIN}` : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'`,
    // Next inlines critical CSS, and the viewer writes style attributes every frame.
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${assets}`,
    `media-src 'self' blob:${assets}`,
    "font-src 'self' data:",
    `connect-src 'self'${assets}`,
    `frame-src 'self' ${PLAYERS.join(" ")}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    frameAncestors,
  ].join("; ");
}

/** Everything that is true of every route. */
const BASELINE = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  /*
   * None of these are used, so all of them are refused. A book is pages, text and the
   * occasional embedded player — it has no business asking for a camera.
   */
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), midi=()",
  },
  /*
   * HSTS, for two years, including subdomains.
   *
   * Sent unconditionally rather than gated on NODE_ENV: browsers ignore it over plain HTTP,
   * so it is inert on localhost and there is no branch to get wrong. `preload` is left off
   * deliberately — it is a one-way door that commits every subdomain of the registered
   * domain to HTTPS for ever, and that is a decision for whoever owns the domain.
   */
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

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
   *
   * **This is why the build passes `--webpack`.** Next 16 made Turbopack the default, and
   * Turbopack does not apply this mapping — it was tried, and the build stopped with 114
   * `Module not found: Can't resolve './manifest.js'`-style errors across every workspace
   * package. Turbopack has no equivalent of `resolve.extensionAlias`, so migrating means
   * rewriting every cross-package import to extensionless or `.ts`, which is a change to
   * the packages rather than to the bundler config. Worth doing; not worth bundling into a
   * security upgrade. Until then the flag is explicit in `package.json`, because with a
   * `webpack` config and no `turbopack` config Next 16 refuses to build rather than guess.
   */
  /**
   * Security headers, scoped by route because the product needs two different frame policies.
   *
   * `/embed/*` is the surface the oEmbed endpoint hands out as an `<iframe src>`, so it has
   * to be framable by anybody — that is what it is for. Every other route is authoring,
   * account or reader chrome, and framing those is clickjacking with no legitimate use, so
   * they refuse it. Getting this backwards in either direction is a product bug rather than
   * a hardening one: deny everywhere and every embed on the internet breaks; allow
   * everywhere and the editor can be framed under someone else's buttons.
   *
   * `X-Frame-Options` is sent alongside `frame-ancestors` for browsers that never learned
   * the CSP directive. It has no "these two origins" form, so the embed route simply omits
   * it and lets the CSP carry the policy.
   */
  async headers() {
    return [
      {
        source: "/embed/:path*",
        headers: [...BASELINE, { key: "Content-Security-Policy", value: csp("frame-ancestors *") }],
      },
      {
        /*
         * Everything except the embed route, and the exclusion is load-bearing.
         *
         * Next applies every matching rule in order and a later one overwrites the same
         * header key, so a plain `/:path*` catch-all listed after the embed rule silently
         * put `frame-ancestors 'none'` and `X-Frame-Options: DENY` back onto `/embed/*` —
         * measured, not guessed: every embedded book on the internet would have stopped
         * rendering. Reordering does not fix it either, because `X-Frame-Options` has no
         * "any origin" value to override it with and `headers()` cannot remove a header.
         * So the catch-all has to not match in the first place.
         */
        source: "/((?!embed/).*)",
        headers: [
          ...BASELINE,
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Content-Security-Policy",
            value: csp("frame-ancestors 'none'"),
          },
        ],
      },
    ];
  },
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    };
    return config;
  },
};

export default config;
