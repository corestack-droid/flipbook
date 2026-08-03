import type { PaletteName, TypePairName } from "@flipbook/core";

/** Page geometry. Width is fixed at 560 design units; height comes from here. */
export type PageRatio = "4:5" | "3:4" | "A4" | "Tall" | "Square";

export const PAGE_WIDTH = 560;

export const RATIO_HEIGHT: Record<PageRatio, number> = {
  "4:5": 700,
  "3:4": 747,
  A4: 792,
  Tall: 840,
  Square: 560,
};

/**
 * How a chapter's pages are arranged.
 *
 * Each system emits a fixed seven-slot sequence per chapter. Fixed rather than
 * generated, because a catalogue's rhythm — where the eye rests, where it is
 * asked to slow down — is an editorial decision, not something to randomise.
 */
export type LayoutStyle = "Editorial" | "Collage" | "Gallery" | "Index";

export type SlotKind =
  | "hero"
  | "duo"
  | "quad"
  | "grid6"
  | "bleed"
  | "collage"
  | "film"
  | "quote";

export const LAYOUT_SEQUENCES: Record<LayoutStyle, readonly SlotKind[]> = {
  Editorial: ["hero", "duo", "duo", "film", "quad", "duo", "quote"],
  Collage: ["collage", "duo", "collage", "film", "collage", "quad", "quote"],
  Gallery: ["bleed", "duo", "bleed", "film", "bleed", "hero", "quote"],
  Index: ["grid6", "grid6", "duo", "film", "grid6", "grid6", "quote"],
};

/** How many products each slot consumes. */
export const SLOT_CAPACITY: Record<SlotKind, number> = {
  hero: 1,
  duo: 2,
  quad: 4,
  grid6: 6,
  bleed: 1,
  collage: 3,
  film: 1,
  quote: 0,
};

export interface Product {
  code: string;
  name: string;
  material: string;
  description: string;
  price: number;
  colourways: string[];
  sizes: string[];
  leadTime: string;
}

export type PageType =
  | "cover"
  | "statement"
  | "quote"
  | "contents"
  | "chapter"
  | "video"
  | "products"
  | "index"
  | "credits"
  | "back";

export interface CataloguePage {
  /** 1-based, for the footer. */
  n: number;
  type: PageType;
  /** For `products` pages, which arrangement. */
  slot?: SlotKind;
  chapter?: string;
  title?: string;
  intro?: string;
  numeral?: string;
  quote?: string;
  attribution?: string;
  products?: Product[];
  rows?: { num: string; title: string; page?: number }[];
}

export interface Brand {
  name: string;
  titleTop: string;
  titleBottom: string;
  season: string;
  addr1: string;
  addr2: string;
  site: string;
  colophon: string;
}

export interface CatalogueConfig {
  preset: string;
  palette: PaletteName;
  typePair: TypePairName;
  accent: string;
  typeScale: number;
  /** Section margin in design units, 20–80. */
  margin: number;
  layoutStyle: LayoutStyle;
  pageRatio: PageRatio;
  /** 8–60, always even so spreads pair. */
  pageCount: number;
  /** 1–4. */
  chapterCount: number;
  brand: Brand;
  currency: string;
  showPrices: boolean;
  showFooter: boolean;
  detailLabel: string;
  ctaLabel: string;
  flipMs: number;
}

export const DEFAULT_BRAND: Brand = {
  name: "SOLENNE",
  titleTop: "The Winter",
  titleBottom: "Catalogue",
  season: "AUTUMN — WINTER 2027",
  addr1: "14 Rue des Archives, Paris",
  addr2: "28 Redchurch Street, London",
  site: "solenne.example",
  colophon: "AW27 · PRINTED IN A LIMITED RUN OF 900",
};

export const DEFAULT_CONFIG: CatalogueConfig = {
  preset: "quiet",
  palette: "paper",
  typePair: "garamond",
  accent: "#8A7365",
  typeScale: 1,
  margin: 44,
  layoutStyle: "Editorial",
  pageRatio: "A4",
  pageCount: 40,
  chapterCount: 4,
  brand: DEFAULT_BRAND,
  currency: "$",
  showPrices: true,
  showFooter: true,
  detailLabel: "DETAILS",
  ctaLabel: "ADD TO ORDER",
  flipMs: 700,
};
