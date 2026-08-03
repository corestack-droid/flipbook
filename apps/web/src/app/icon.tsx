import { ImageResponse } from "next/og";
import { Mark } from "@/components/Logo";
import { ogFonts } from "@/lib/og";

export const runtime = "nodejs";
export const size = { width: 32, height: 32 };
export const contentType = "image/png";

/**
 * The favicon.
 *
 * Rendered from the same `Mark` the nav uses rather than drawn again, so the tab
 * icon cannot drift from the product. It takes the inverted variant — navy fill,
 * white Q — because at tab size a 1.5px border around a rounded square around a
 * letterform is more detail than survives.
 *
 * 32px rather than 16: browsers downscale, and a 16px source has nothing to give
 * a 2× display.
 *
 * Fonts have to be handed over explicitly. Satori has no system fonts, so a named
 * family it was not given fails the render outright — which is how this first
 * broke the build.
 */
export default async function Icon() {
  const fonts = await ogFonts();

  return new ImageResponse(
    (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: "100%",
          height: "100%",
        }}
      >
        <Mark size={32} variant="favicon" />
      </div>
    ),
    { ...size, fonts },
  );
}
