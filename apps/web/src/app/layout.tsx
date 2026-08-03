import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Archivo, Bodoni_Moda, EB_Garamond, Jost, Lora, Sora } from "next/font/google";
import "./globals.css";

/**
 * Two font sets, for two different things.
 *
 * Sora is the *brand* — every piece of chrome the product owns. The five faces
 * below are the *document*: `TYPE_PAIRS` lets whoever made a book choose its
 * typography, and that choice is saved into the manifest. Dropping them during
 * the rebrand silently fell every existing book's contents page, search results
 * and text layer back to Georgia.
 *
 * Same split as the palettes: the brand governs the furniture, the book governs
 * the page.
 */

/**
 * Sora — the chrome.
 *
 * `nextstep.css` sets `--font: 'Sora'` and nothing else, so hierarchy is weight
 * and size rather than a second family. `next/font` self-hosts it at build time,
 * so there is no request to Google and nothing for an embed's CSP to block.
 */
const sora = Sora({
  subsets: ["latin"],
  weight: ["500", "600", "700", "800"],
  variable: "--ns-font",
  display: "swap",
});

/** The three pairings a book can be set in — see `TYPE_PAIRS`. */
const garamond = EB_Garamond({
  subsets: ["latin"],
  weight: ["400", "500"],
  style: ["normal", "italic"],
  variable: "--fb-font-garamond",
  display: "swap",
});

const bodoni = Bodoni_Moda({
  subsets: ["latin"],
  weight: ["400", "500"],
  style: ["normal", "italic"],
  variable: "--fb-font-bodoni",
  display: "swap",
});

const lora = Lora({
  subsets: ["latin"],
  weight: ["400", "500"],
  style: ["normal", "italic"],
  variable: "--fb-font-lora",
  display: "swap",
});

const archivo = Archivo({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--fb-font-archivo",
  display: "swap",
});

const jost = Jost({
  subsets: ["latin"],
  weight: ["300", "400", "500"],
  variable: "--fb-font-jost",
  display: "swap",
});

const fontVars = [sora, garamond, bodoni, lora, archivo, jost]
  .map((f) => f.variable)
  .join(" ");

export const metadata: Metadata = {
  title: "Quire",
  description: "Turn a PDF into a flipbook you can share with a link.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={fontVars}>
      <body>{children}</body>
    </html>
  );
}
