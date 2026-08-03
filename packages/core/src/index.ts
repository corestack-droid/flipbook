/**
 * The shared contract. Deliberately free of Node built-ins so the viewer can
 * import these types without dragging server code into a browser bundle —
 * anything Node-specific lives behind its own subpath (e.g. `./slug`).
 */
export * from "./palettes.js";
export * from "./backgrounds.js";
export * from "./presets.js";
export * from "./manifest.js";
export * from "./storage.js";
export * from "./renderer.js";
/* Also on its own subpath, `@flipbook/core/embed`, because the viewer needs it and
   must not pull the storage driver's S3 client into a bundle that ships to browsers. */
export * from "./embed.js";
