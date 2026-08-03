import {
  LAYOUT_SEQUENCES,
  SLOT_CAPACITY,
  type CataloguePage,
  type CatalogueConfig,
  type Product,
} from "./types";

/**
 * Build the page set from a configuration.
 *
 * Book order, from the design system:
 *
 *   cover · statement · contents · quote
 *   (chapter opener + 7 slots) × N
 *   index × 2 · credits · back
 *
 * then padded or trimmed to the requested length. Deterministic — the same
 * config always yields the same catalogue, so nudging the page count doesn't
 * reshuffle everything the client already approved.
 */

const CHAPTERS = [
  { numeral: "I", name: "OUTERWEAR", intro: "Cloth chosen for weight, cut for winter light." },
  { numeral: "II", name: "KNITWEAR", intro: "Spun in Biella. Softer on the second wearing." },
  { numeral: "III", name: "TAILORING", intro: "A shoulder that holds its line without insisting." },
  { numeral: "IV", name: "ACCESSORIES", intro: "The last decision, and often the one remembered." },
];

const MATERIALS = [
  "Double-faced cashmere",
  "Wool flannel, 340g",
  "Boiled merino",
  "Brushed alpaca",
  "Irish linen canvas",
  "Waxed cotton twill",
  "Silk habotai",
  "Shetland lambswool",
];

const NAMES = [
  "Aubry Coat", "Vasse Overshirt", "Perrin Knit", "Lisette Cardigan",
  "Marchand Trouser", "Delaunay Blazer", "Estelle Scarf", "Roux Gilet",
  "Corbin Parka", "Amiel Jumper", "Sylvain Shirt", "Noual Skirt",
  "Bertin Jacket", "Fresnay Dress", "Olivier Belt", "Camille Gloves",
];

const COLOURWAYS = [
  ["#2A2724", "#8A7365", "#D8D3C4"],
  ["#1B1F22", "#5E7480", "#E6EAEB"],
  ["#63534E", "#A9736A", "#EFE4DE"],
  ["#3F4A32", "#6E7358", "#E9E5D9"],
];

const SIZES = ["XS", "S", "M", "L", "XL"];

/** Stable pseudo-random, so a catalogue looks the same on every render. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function buildProducts(count: number, currency: string): Product[] {
  const random = seeded(0x5013e);
  return Array.from({ length: count }, (_, i) => ({
    code: `AW27·${String(100 + i * 7).padStart(3, "0")}`,
    name: NAMES[i % NAMES.length],
    material: MATERIALS[i % MATERIALS.length],
    description:
      "Cut on a straight shoulder with a hand-finished placket. Made to order in Portugal, in a run small enough that the maker signs the label.",
    price: Math.round((180 + random() * 720) / 5) * 5,
    colourways: COLOURWAYS[i % COLOURWAYS.length],
    sizes: SIZES.slice(0, 3 + (i % 3)),
    leadTime: `${3 + (i % 4)}–${6 + (i % 4)} weeks`,
    currencySymbol: currency,
  })) as Product[];
}

export function generateCatalogue(config: CatalogueConfig): CataloguePage[] {
  const sequence = LAYOUT_SEQUENCES[config.layoutStyle];
  const chapters = CHAPTERS.slice(0, config.chapterCount);

  // Enough products for every slot in every chapter, so no page runs short.
  const needed = chapters.length * sequence.reduce((n, s) => n + SLOT_CAPACITY[s], 0);
  const products = buildProducts(Math.max(needed, 12), config.currency);
  let cursor = 0;
  const take = (n: number) => {
    const slice = Array.from({ length: n }, () => products[cursor++ % products.length]);
    return slice;
  };

  const pages: CataloguePage[] = [];

  pages.push({ n: 0, type: "cover" });
  pages.push({
    n: 0,
    type: "statement",
    chapter: config.brand.name,
    intro:
      "We make a small number of things each season and we make them properly. Nothing here is designed to be replaced next year.",
  });
  pages.push({
    n: 0,
    type: "contents",
    chapter: "CONTENTS",
    title: "Contents",
    rows: chapters.map((c, i) => ({ num: c.numeral, title: c.name })),
  });
  pages.push({
    n: 0,
    type: "quote",
    chapter: config.brand.name,
    quote: "“Buy once, and buy it because you looked at it for a long time.”",
    attribution: "Marguerite Osten, Director",
  });

  chapters.forEach((chapter, index) => {
    pages.push({
      n: 0,
      type: "chapter",
      numeral: chapter.numeral,
      chapter: chapter.name,
      intro: chapter.intro,
    });

    for (const slot of sequence) {
      if (slot === "quote") {
        pages.push({
          n: 0,
          type: "quote",
          chapter: chapter.name,
          quote: "“The best thing in the wardrobe is the one you stop noticing.”",
          attribution: chapter.name,
        });
        continue;
      }

      // `film` becomes a video page on even chapters and a hero elsewhere, so
      // the motion is spaced through the book rather than clustered.
      if (slot === "film") {
        pages.push(
          index % 2 === 0
            ? {
                n: 0,
                type: "video",
                chapter: chapter.name,
                title: `${chapter.name} in motion`,
                intro: "Filmed in the atelier, one take, no styling between shots.",
              }
            : { n: 0, type: "products", slot: "hero", chapter: chapter.name, products: take(1) },
        );
        continue;
      }

      pages.push({
        n: 0,
        type: "products",
        slot,
        chapter: chapter.name,
        products: take(SLOT_CAPACITY[slot]),
      });
    }
  });

  const all = products.slice(0, Math.min(products.length, 48));
  pages.push({
    n: 0,
    type: "index",
    chapter: "INDEX",
    title: "Index of pieces — I & II",
    products: all.slice(0, Math.ceil(all.length / 2)),
  });
  pages.push({
    n: 0,
    type: "index",
    chapter: "INDEX",
    title: "Index of pieces — III & IV",
    products: all.slice(Math.ceil(all.length / 2)),
  });
  pages.push({
    n: 0,
    type: "credits",
    chapter: "COLOPHON",
    title: "Credits",
    rows: [
      { num: "DIRECTION", title: "Marguerite Osten" },
      { num: "PHOTOGRAPHY", title: "Studio Vaux, Paris" },
      { num: "STYLING", title: "Ines Brochard" },
      { num: "CASTING", title: "Atelier Nine" },
      { num: "PRINT", title: "Offset, 150gsm uncoated" },
      { num: "TYPE", title: "EB Garamond & Helvetica" },
      { num: "MILLS", title: "Biella · Huddersfield · Kyoto" },
      { num: "ORDERS", title: "orders@solenne.example" },
    ],
  });
  pages.push({ n: 0, type: "back" });

  // Trim from just before the closing matter, and pad with pull quotes there
  // too, so the front of the book and its ending both stay intact.
  const target = Math.max(8, config.pageCount);
  while (pages.length > target && pages.length > 8) pages.splice(pages.length - 5, 1);
  while (pages.length < target) {
    pages.splice(pages.length - 4, 0, {
      n: 0,
      type: "quote",
      chapter: config.brand.name,
      quote: "“Buy once.”",
      attribution: config.brand.season,
    });
  }

  pages.forEach((page, i) => {
    page.n = i + 1;
  });
  return pages;
}
