import * as mupdf from "mupdf";
import sharp from "sharp";
import { VARIANT_WIDTH, type Variant } from "@flipbook/core";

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
  const scale = masterScale(widthPt, heightPt);
  const pixmap = page.toPixmap(
    mupdf.Matrix.scale(scale, scale),
    mupdf.ColorSpace.DeviceRGB,
    false,
    true,
  );

  let master: sharp.Sharp;
  try {
    const { data, options } = toSharpInput(pixmap);
    master = sharp(data, options);
  } finally {
    // The pixel data is copied into a Buffer above, so the pixmap can go now
    // rather than being held for the whole encode.
    pixmap.destroy();
  }

  const [thumb, screen, lqipBuffer] = await Promise.all([
    encode(master, VARIANT_WIDTH.thumb),
    encode(master, VARIANT_WIDTH.screen),
    master
      .clone()
      .resize({ width: 20, withoutEnlargement: true })
      .webp({ quality: 25, effort: 0 })
      .toBuffer(),
  ]);

  return {
    variants: { thumb, screen },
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
  options: sharp.SharpOptions;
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

async function encode(master: sharp.Sharp, width: number): Promise<Uint8Array> {
  const buffer = await master
    .clone()
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: width <= VARIANT_WIDTH.thumb ? 70 : 82, effort: 4 })
    .toBuffer();
  return new Uint8Array(buffer);
}
