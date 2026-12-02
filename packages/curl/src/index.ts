/**
 * The 3D page-curl renderer.
 *
 * `@flipbook/fold` decides *where* the crease is and how a gesture drives it;
 * this package decides what the sheet looks like wrapped around that crease.
 * The two ends of a turn agree exactly — see the radius-zero identity in
 * `wrap.ts` — so the flat fold remains the fallback rather than a second engine.
 */
export * from "./wrap.js";
export * from "./cover.js";
export * from "./mesh.js";
export * from "./textures.js";
export * from "./renderer.js";
export * from "./light.js";
export * from "./shadow.js";
