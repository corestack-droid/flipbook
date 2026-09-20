/**
 * Backgrounds for the stage the book sits on.
 *
 * Two kinds, and the distinction is deliberate. A book can carry an *uploaded* image —
 * a brand photograph, a studio backdrop — which is stored like any other asset. Or it
 * can use one of these, which are not images at all but CSS: a few hundred bytes each,
 * nothing to fetch, sharp at any size and on any display.
 *
 * There is no stock photo library here on purpose. Shipping one means shipping
 * photographs, and photographs have owners; a set of gradients written by hand is a
 * smaller offer that is honestly ours to give. Anyone who wants a photograph uploads
 * theirs.
 *
 * Each is designed against the book rather than in isolation — a stage is a surface a
 * white-ish rectangle sits on, so these are mostly quiet, and the light in them falls
 * roughly where the book does.
 */

export interface Background {
  id: string;
  label: string;
  /** A CSS `background-image` value. Layered over the palette's own stage colour. */
  css: string;
  /** Whether the book's own drop shadow needs to be stronger to read against it. */
  light: boolean;
}

/**
 * What a book with no background chosen shows: white, one step under the paper.
 *
 * "None" used to leave the palette's own stage colour, which is a near-black room in every
 * palette — deliberate, and explained in palettes.ts, because a page needs somewhere darker
 * than itself to be lit against. It was also not what "None" means to anyone reading the
 * word, so it is white now.
 *
 * **`#ffffff` was one shade too far, and the amount is the whole point.** The paper is
 * `--fb-paper`, `#fbfaf7` — so a pure white stage is *brighter* than the pages lying on it,
 * which is a relationship no desk and no sheet of paper have ever had. It reads fine until
 * something exposes bare stage the size of a page: opening or closing a cover does exactly
 * that, since a cover spread has one side only, and the bare half was then reported twice as
 * a blank white page beside the book. Measured at the time: stage 254–255 against paper 251,
 * with the sheet's warm halo and the stage's pool of light both ruled out by switching each
 * off and re-reading the same pixels — neither moved it by more than five levels.
 *
 * `#f4f2ed` is seven levels under the paper and carries its warmth, so "None" still reads as
 * a white room rather than a grey one, and the page is once again the lightest thing in the
 * frame. `light: true` still firms up the book's own shadow, because a pale stage is still a
 * pale stage. The dark room remains one click away as Studio.
 */
export const PLAIN_STAGE: Background = {
  id: "none",
  label: "None",
  light: true,
  css: "linear-gradient(180deg, #f4f2ed 0%, #f4f2ed 100%)",
};

export const BACKGROUNDS: Background[] = [
  {
    id: "studio",
    label: "Studio",
    light: false,
    // A single soft key light, high and slightly behind — the standard way a product
    // is lit for a photograph, and the reason the book looks placed rather than pasted.
    css: "radial-gradient(120% 90% at 50% -10%, #3a3a40 0%, #1b1b1f 55%, #121215 100%)",
    },
  {
    id: "gallery",
    label: "Gallery",
    light: true,
    css: "linear-gradient(180deg, #f4f4f2 0%, #e6e6e2 55%, #dcdcd6 100%)",
  },
  {
    id: "sand",
    label: "Sand",
    light: true,
    css: "radial-gradient(100% 80% at 50% 0%, #f3ece1 0%, #e4d9c8 60%, #d6c9b4 100%)",
  },
  {
    id: "slate",
    label: "Slate",
    light: false,
    css: "linear-gradient(165deg, #2b3440 0%, #1e252e 60%, #171c22 100%)",
  },
  {
    id: "ink",
    label: "Ink",
    light: false,
    css: "radial-gradient(90% 70% at 50% 40%, #23232a 0%, #101014 70%)",
  },
  {
    id: "sage",
    label: "Sage",
    light: true,
    css: "linear-gradient(180deg, #eef1ea 0%, #dce3d6 60%, #cdd6c5 100%)",
  },
  {
    id: "dusk",
    label: "Dusk",
    light: false,
    // The one with any colour in it. Kept desaturated so it stays a background:
    // a saturated stage competes with whatever is printed on the page.
    css: "linear-gradient(170deg, #2f2a3d 0%, #241f30 45%, #17141f 100%)",
  },
  {
    id: "linen",
    label: "Linen",
    light: true,
    // Two crossed gradients at a shallow angle read as a woven surface without an
    // image behind them — the repeat is small enough to be texture, not pattern.
    css:
      "repeating-linear-gradient(45deg, rgb(0 0 0 / 2.5%) 0 2px, transparent 2px 4px)," +
      "repeating-linear-gradient(-45deg, rgb(0 0 0 / 2%) 0 2px, transparent 2px 4px)," +
      "linear-gradient(180deg, #f0ece5 0%, #e2dcd1 100%)",
  },
];

export const backgroundById = (id: string | null | undefined): Background | null =>
  id ? (BACKGROUNDS.find((b) => b.id === id) ?? null) : null;
