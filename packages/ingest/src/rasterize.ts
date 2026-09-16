import * as mupdf from "mupdf";
import sharp from "sharp";
/*
 * The types by name, not off the default import.
 *
 * sharp ships `export = sharp`, a function with a namespace hung off it. Until 0.34 the
 * namespace was reachable as `Sharp` from the default import; it is not any more, and
 * the upgrade that closed the libvips CVEs turned every such annotation into
 * "Cannot find namespace 'sharp'". The values still come from the default import — only the
 * types moved.
 */
import type { Sharp, SharpOptions } from "sharp";
import { VARIANT_WIDTH, type Variant } from "@flipbook/core";
import type { Half } from "./plan.js";

/**
 * Cap on rasterisation scale, ~432 DPI. Without it a small page (a business
 * card, a ticket) would be blown up to the zoom target and we'd spend memory
 * inventing detail the source never had.
 */
const MAX_SCALE = 6;

/** Guard against a pathological page allocating gigabytes. */
const MAX_MASTER_PIXELS = 40_000_000;

export interface RasterisedPage {
  variants: Record<Variant, Uint8Array>;
  /** Inline blurred placeholder, as a data URI. */
  lqip: string;
}

/**
 * Rasterise a page once at the largest size we need, then downscale.
 *
 * Rendering three times would triple the expensive part; downsampling from a
 * single high-resolution master is both faster and visibly sharper than
 * rasterising each size independently.
 */
export async function rasterizePage(
  page: mupdf.Page,
  widthPt: number,
  heightPt: number,
): Promise<RasterisedPage> {
  const master = await rasterise(page, widthPt, heightPt, widthPt);
  return encodeSlot(master, null);
}

/** A page rendered once, at a resolution chosen for the slots cut out of it. */
export interface Master {
  image: Sharp;
  width: number;
  height: number;
}

/**
 * Rasterise a page once, at a resolution chosen for what will be cut out of it.
 *
 * `slotWidthPt` is the width of a finished book page rather than of the PDF page: when a
 * spread is cut in two, each half has to carry a full page's worth of detail, so the
 * scale is picked for the half and the whole sheet is rendered at twice that. Rendering
 * each half separately would rasterise the same page twice, which is the expensive part.
 */
export async function rasterise(
  page: mupdf.Page,
  widthPt: number,
  heightPt: number,
  slotWidthPt: number,
): Promise<Master> {
  const scale = masterScale(slotWidthPt, heightPt);
  const pixmap = page.toPixmap(
    mupdf.Matrix.scale(scale, scale),
    mupdf.ColorSpace.DeviceRGB,
    false,
    true,
  );

  try {
    const { data, options } = toSharpInput(pixmap);
    return {
      image: sharp(data, options),
      width: pixmap.getWidth(),
      height: pixmap.getHeight(),
    };
  } finally {
    // The pixel data is copied into a Buffer above, so the pixmap can go now
    // rather than being held for the whole encode.
    pixmap.destroy();
  }
}

/**
 * Encode one book page out of a rendered sheet.
 *
 * Every variant starts from its own clone of the master, so the crop is applied per
 * output rather than mutating a pipeline that the other variants also read.
 */
export async function encodeSlot(master: Master, half: Half): Promise<RasterisedPage> {
  // An odd pixel width cannot be halved exactly. The left half takes the extra column,
  // which is invisible at the fold and keeps the two halves from overlapping.
  const halfWidth = Math.floor(master.width / 2);
  const region = half
    ? {
        left: half === "left" ? 0 : master.width - halfWidth,
        top: 0,
        width: halfWidth,
        height: master.height,
      }
    : null;
  const slot = () => (region ? master.image.clone().extract(region) : master.image.clone());

  const [thumb, compact, screen, lqipBuffer] = await Promise.all([
    encode(slot(), VARIANT_WIDTH.thumb),
    encode(slot(), VARIANT_WIDTH.compact),
    encode(slot(), VARIANT_WIDTH.screen),
    slot().resize({ width: 20, withoutEnlargement: true }).webp({ quality: 25, effort: 0 }).toBuffer(),
  ]);

  return {
    variants: { thumb, compact, screen },
    lqip: `data:image/webp;base64,${lqipBuffer.toString("base64")}`,
  };
}

function masterScale(widthPt: number, heightPt: number): number {
  if (widthPt <= 0 || heightPt <= 0) return 1;

  // The master only has to satisfy the largest variant we now keep. Dropping
  // the 3000px zoom render roughly halves both rasterisation time and peak
  // memory per page.
  let scale = Math.min(VARIANT_WIDTH.screen / widthPt, MAX_SCALE);

  const pixels = widthPt * scale * (heightPt * scale);
  if (pixels > MAX_MASTER_PIXELS) {
    scale *= Math.sqrt(MAX_MASTER_PIXELS / pixels);
  }

  return Math.max(scale, 0.1);
}

/**
 * Hand MuPDF's pixel buffer to sharp directly when the layout allows it,
 * skipping a PNG encode and immediate decode. Padded strides are rare but do
 * happen, and sharp's raw input has no way to express them — fall back to PNG.
 */
function toSharpInput(pixmap: mupdf.Pixmap): {
  data: Buffer;
  options: SharpOptions;
} {
  const width = pixmap.getWidth();
  const height = pixmap.getHeight();
  const channels = pixmap.getNumberOfComponents();

  if (
    pixmap.getStride() === width * channels &&
    (channels === 3 || channels === 4)
  ) {
    return {
      data: Buffer.from(pixmap.getPixels()),
      options: {
        raw: { width, height, channels: channels as 3 | 4 },
        limitInputPixels: false,
      },
    };
  }

  return {
    data: Buffer.from(pixmap.asPNG()),
    options: { limitInputPixels: false },
  };
}

/** Callers hand this its own pipeline, already cropped to the slot. */
async function encode(slot: Sharp, width: number): Promise<Uint8Array> {
  const buffer = await slot
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: width <= VARIANT_WIDTH.thumb ? 70 : 82, effort: 4 })
    .toBuffer();
  return new Uint8Array(buffer);
}
