import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { createStorage } from "@flipbook/core/config";
import { keys, type Manifest } from "@flipbook/core";

/**
 * Assets for the OG card.
 *
 * Satori is not a browser: it cannot fetch anything and it cannot decode WebP.
 * Both of the things this card is made of — the typefaces and the cover — have
 * to arrive as bytes it already understands.
 */

const FONT_DIR = join(process.cwd(), "src", "lib", "og-fonts");

export interface OgFont {
  name: string;
  data: ArrayBuffer;
  weight: 500 | 600 | 700 | 800;
  style: "normal";
}

let fonts: Promise<OgFont[]> | null = null;

/**
 * Sora, as TrueType, at the four weights the brand stylesheet uses.
 *
 * One family — `--font: 'Sora'` is the whole type system, so hierarchy here is
 * weight and size rather than a display/body pairing.
 *
 * Committed rather than fetched, because Google serves whatever format the
 * requesting agent claims to support: `next/font`'s WOFF2 is unreadable to
 * Satori, and an old-IE user agent gets an EOT, which is unreadable to
 * everything. Subset to Latin-1 plus the punctuation a title actually uses.
 *
 * Read once per process. Crawlers arrive in bursts and this is pure I/O.
 */
export function ogFonts(): Promise<OgFont[]> {
  fonts ??= Promise.all(
    (
      [
        ["sora-500.ttf", "Sora", 500],
        ["sora-600.ttf", "Sora", 600],
        ["sora-700.ttf", "Sora", 700],
        ["sora-800.ttf", "Sora", 800],
      ] as const
    ).map(async ([file, name, weight]) => {
      const buffer = await readFile(join(FONT_DIR, file));
      return {
        name,
        weight,
        style: "normal" as const,
        data: buffer.buffer.slice(
          buffer.byteOffset,
          buffer.byteOffset + buffer.byteLength,
        ) as ArrayBuffer,
      };
    }),
  ).catch((error) => {
    // Never let a missing font turn into a broken image in someone's feed.
    fonts = null;
    throw error;
  });
  return fonts;
}

/**
 * The cover, as a PNG data URL.
 *
 * Pages are stored as WebP, which Satori cannot decode — it would render an
 * empty box with no error. Read straight from storage rather than over HTTP:
 * the card must be a lookup and a decode, never a request back into our own
 * app, because Slack and X give up after a couple of seconds.
 */
export async function coverDataUrl(slug: string): Promise<string | null> {
  try {
    const storage = await createStorage();
    const webp = await storage.get(keys.page(slug, 0, "thumb"));
    if (!webp) return null;
    const png = await sharp(Buffer.from(webp))
      // The card draws it at 290px wide; anything larger is bytes Satori has to
      // decode for pixels nobody sees.
      .resize({ width: 580, withoutEnlargement: true })
      .png({ compressionLevel: 6 })
      .toBuffer();
    return `data:image/png;base64,${png.toString("base64")}`;
  } catch {
    // A card without a cover still beats no card.
    return null;
  }
}

/**
 * Strip a file extension off a dynamic segment.
 *
 * These routes are advertised as `/og/{slug}.png` and `/qr/{slug}.svg` because
 * some crawlers and most design tools want a URL that looks like a file. Next
 * captures that extension as part of the slug, so it has to come back off — and
 * both spellings must keep working, since links are already in the wild.
 */
export function bareSlug(segment: string, extension: string): string {
  return segment.replace(new RegExp(`\\.${extension}$`, "i"), "");
}

/** Portrait sources get the stacked-sheet layout; landscape gets the centred one. */
export function isLandscape(manifest: Manifest | null): boolean {
  const first = manifest?.pages[0];
  return Boolean(first && first.width > first.height);
}

/**
 * Crawlers hit this hard and it only changes when the book does.
 *
 * `stale-while-revalidate` is the important one: a re-theme should not make the
 * next scraper wait for a fresh render.
 */
export const OG_CACHE =
  "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800";
