import type { Metadata } from "next";
import { Catalogue } from "@/catalogue/Catalogue";
import "@/catalogue/catalogue.css";

export const metadata: Metadata = {
  title: "Solenne AW27 — Catalogue Builder",
  description:
    "A product catalogue as a physical book, built from a configuration and turned with a real corner fold.",
};

export default function CataloguePage() {
  return <Catalogue />;
}
