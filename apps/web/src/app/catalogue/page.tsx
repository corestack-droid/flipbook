import type { Metadata } from "next";
import { Catalogue } from "@/catalogue/Catalogue";
import "@/catalogue/catalogue.css";

/**
 * A demo of the fold engine, kept but no longer linked from the landing page.
 *
 * It came with the Solenne design handoffs and has its own nav and its own
 * stylesheet — which is exactly why it stopped being the answer to "see an
 * example": it is not Quire, and offering it as one made the product look like
 * two different products.
 *
 * `noindex` for the same reason. It should not compete with Quire in search.
 */
export const metadata: Metadata = {
  title: "Fold engine demo · Quire",
  description:
    "A product catalogue as a physical book, built from a configuration and turned with a real corner fold.",
  robots: { index: false, follow: false },
};

export default function CataloguePage() {
  return <Catalogue />;
}
