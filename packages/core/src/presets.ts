import type { PaletteName, TypePairName } from "./palettes.js";

/**
 * Named looks, from the Solenne design system.
 *
 * A preset is one choice that sets palette, type pairing, accent and scale
 * together. That is deliberately coarser than exposing four separate controls:
 * the combinations that work are the ones a designer already chose, and letting
 * someone pair Noir with a 130% Lora is offering them a way to make it worse.
 * Individual controls still exist — they just override a preset rather than
 * replace it.
 */

export interface Preset {
  id: string;
  name: string;
  /** One line on what it is for, shown under the name. */
  note: string;
  palette: PaletteName;
  typePair: TypePairName;
  accent: string;
  typeScale: number;
}

export const PRESETS: readonly Preset[] = [
  {
    id: "trust",
    name: "Next Step",
    note: "Navy and teal, on the brand. The default.",
    palette: "trust",
    typePair: "lora",
    accent: "#00A884",
    typeScale: 1,
  },
  {
    id: "quiet",
    name: "Solenne · Quiet",
    note: "Warm paper, old-style serif. The default.",
    palette: "paper",
    typePair: "garamond",
    accent: "#8A7365",
    typeScale: 1,
  },
  {
    id: "maison-noir",
    name: "Maison Noir",
    note: "Near-black with brass. For lookbooks and evening wear.",
    palette: "noir",
    typePair: "bodoni",
    accent: "#B99A6B",
    typeScale: 1.04,
  },
  {
    id: "atelier-blush",
    name: "Atelier Blush",
    note: "Soft rose, humanist type. Editorial and unhurried.",
    palette: "blush",
    typePair: "lora",
    accent: "#A9736A",
    typeScale: 1,
  },
  {
    id: "cold-store",
    name: "Cold Store",
    note: "Cool grey, high-contrast Didone. Technical catalogues.",
    palette: "ash",
    typePair: "bodoni",
    accent: "#5E7480",
    typeScale: 0.94,
  },
  {
    id: "bone-press",
    name: "Bone Press",
    note: "Uncoated stock and olive. Reads like letterpress.",
    palette: "bone",
    typePair: "garamond",
    accent: "#6E7358",
    typeScale: 1.06,
  },
  {
    id: "studio-square",
    name: "Studio Square",
    note: "Clean paper, geometric sans. Product-forward.",
    palette: "paper",
    typePair: "lora",
    accent: "#6E7358",
    typeScale: 0.98,
  },
];

export const DEFAULT_PRESET = PRESETS[0];

export function presetById(id: string | null | undefined): Preset | undefined {
  return PRESETS.find((preset) => preset.id === id);
}
