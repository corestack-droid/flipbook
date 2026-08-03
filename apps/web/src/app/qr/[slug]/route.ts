import QRCode from "qrcode";
import { bookUrl, getBook } from "@/lib/books";
import { OG_CACHE, bareSlug } from "@/lib/og";

/**
 * `/qr/[slug].svg` — the printed edition's pointer at the digital one.
 *
 * SVG rather than PNG because the only thing anyone does with this is put it on
 * something physical, where it gets scaled to whatever the layout needs and has
 * to stay crisp at 15mm and at 15cm.
 */

export const runtime = "nodejs";

/** Level M tolerates ~15% damage — enough for print, without inflating the grid. */
const ERROR_CORRECTION = "M";
/**
 * Four modules of quiet zone, per the QR spec. Scanners need the margin to
 * find the symbol at all, and designers reliably crop it off when it is not
 * baked into the file.
 */
const QUIET_ZONE = 4;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const slug = bareSlug((await params).slug, "svg");
  const book = await getBook(slug);
  if (!book) {
    return new Response("Not found", { status: 404 });
  }

  // Navy, matching the app. Themeable so a QR can sit on a coloured
  // page without a white patch around it; the light side is always transparent.
  const url = new URL(request.url);
  const ink = /^#?[0-9a-f]{6}$/i.test(url.searchParams.get("ink") ?? "")
    ? `#${(url.searchParams.get("ink") as string).replace(/^#/, "")}`
    : "#0A2540";

  const svg = await QRCode.toString(bookUrl(slug), {
    type: "svg",
    errorCorrectionLevel: ERROR_CORRECTION,
    margin: QUIET_ZONE,
    color: { dark: ink, light: "#00000000" },
  });

  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": OG_CACHE,
    },
  });
}
