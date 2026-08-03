/**
 * The corner-fold page-turn engine.
 *
 * Shared infrastructure: the PDF viewer and the catalogue builder both render
 * their own page content, but they fold it with this.
 */
export * from "./geometry.js";
export * from "./controller.js";
export * from "./pagination.js";
