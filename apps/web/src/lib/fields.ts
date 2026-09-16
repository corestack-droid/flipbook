/**
 * Reading scalar settings off a PATCH body.
 *
 * Every theme field the editor sends follows one three-way rule: a value sets it, `null`
 * clears it, and anything else leaves the stored value alone. That last case is the one worth
 * having a helper for — a mistyped or half-submitted field silently deleting a setting that
 * was working is the failure mode `audioUrl` was fixed for once already, and each new field
 * is another chance to reintroduce it.
 *
 * In `lib` rather than beside the route so it can be tested. The route is a Next.js handler
 * module; a rule this easy to get wrong should not only be reachable through an HTTP call.
 */

/**
 * A bounded number: a real number sets it, `null` clears it, anything else keeps `current`.
 *
 * **`Number()` alone is not a sufficient test, and the first version of these fields got that
 * wrong.** `Number(null)` and `Number("")` are both `0` and `Number.isFinite(0)` is true, so
 * `null` — sent to *clear* a field — and `""` — which is what an emptied form input posts —
 * both read as a valid zero and stored the clamped minimum. A book meant to open on its cover
 * was pinned to `loadPage: 1`, and clearing a logo width set it to `0.04`. Only a `number`, or
 * a string that is not blank, counts as a value.
 */
export function bounded(
  raw: unknown,
  { lo, hi, whole = false }: { lo: number; hi: number; whole?: boolean },
  current: number | undefined,
): number | undefined {
  if (raw === null) return undefined;
  if (typeof raw === "string" && raw.trim() === "") return current;
  if (typeof raw !== "number" && typeof raw !== "string") return current;
  const n = Number(raw);
  if (!Number.isFinite(n)) return current;
  const clamped = Math.min(Math.max(n, lo), hi);
  return whole ? Math.trunc(clamped) : clamped;
}

/**
 * One of a fixed set of strings, or the value already stored.
 *
 * An unknown value keeps the current one rather than falling back to a default, for the same
 * reason `bounded` does: a typo in a field should not move somebody's toolbar.
 */
export function oneOf<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  current: T | undefined,
): T | undefined {
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw)
    ? (raw as T)
    : current;
}

/**
 * An upper bound for a page number, so a stored theme cannot carry an absurd one.
 *
 * Deliberately not the book's own length: the theme endpoint does not know it, and a theme
 * outlives the document it was written for — replacing a 60-page PDF with a 12-page one would
 * otherwise leave a window pointing past the end. The viewer clamps against the real count on
 * every read, which is the only place that knows it. This is just a sane ceiling on what gets
 * persisted.
 */
export const MAX_PAGE = 100_000;
