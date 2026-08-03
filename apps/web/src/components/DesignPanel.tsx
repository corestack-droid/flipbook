"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  PALETTES,
  PRESETS,
  type PageEffect,
  type PaletteName,
  type TypePairName,
} from "@flipbook/core";
import { workspaceHeaders } from "@/lib/workspace";

/** Only the controls worth exposing here; the rest are panel toggles. */
const CONTROL_LABELS = {
  download: "Download the PDF",
  print: "Print the pages",
  share: "Share button",
  fullscreen: "Fullscreen",
  sound: "Page-turn sound",
} as const;

type ControlName = keyof typeof CONTROL_LABELS;

interface SavedTemplate {
  id: string;
  name: string;
  theme: Record<string, unknown>;
}

type Draft = {
  preset?: string;
  effect: PageEffect;
  controls: Record<string, boolean>;
  palette: PaletteName;
  typePair: TypePairName;
  accent: string;
  typeScale: number;
};

const TYPE_LABELS: Record<TypePairName, string> = {
  garamond: "Garamond & Helvetica",
  bodoni: "Bodoni & Archivo",
  lora: "Lora & Jost",
};

/**
 * Effects, grouped by what they actually do.
 *
 * The first four are bound spreads that differ in paper treatment; the rest
 * present one page at a time with their own motion.
 */
const EFFECTS: [PageEffect, string, string][] = [
  ["magazine", "Magazine", "Corner fold, two-page spread"],
  ["book", "Book", "Fold with harder covers"],
  ["album", "Album", "Fold, softer corners"],
  ["notebook", "Notebook", "Fold with a stitched spine"],
  ["slideshow", "Slide", "One page, sliding across"],
  ["cards", "Cards", "A deck, thrown off the top"],
  ["coverflow", "Coverflow", "Swinging in perspective"],
  ["onepage", "One page", "Plain cross-fade"],
];

const asEffect = (value: unknown): PageEffect =>
  EFFECTS.some(([id]) => id === value) ? (value as PageEffect) : "magazine";

const asPalette = (value: unknown): PaletteName =>
  typeof value === "string" && value in PALETTES ? (value as PaletteName) : "paper";

const asTypePair = (value: unknown): TypePairName =>
  typeof value === "string" && value in TYPE_LABELS
    ? (value as TypePairName)
    : "garamond";

/**
 * Design controls for a published book.
 *
 * Changes apply to the live viewer immediately and save in the background —
 * choosing a look is a visual decision, and making someone press Save to see it
 * turns it into a guessing game.
 */
export function DesignPanel({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SavedTemplate[]>([]);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) return;
    void fetch("/api/templates", { headers: workspaceHeaders() })
      .then((r) => (r.ok ? r.json() : { templates: [] }))
      .then((json: { templates: SavedTemplate[] }) => setSaved(json.templates ?? []))
      .catch(() => {});
  }, [open]);

  const saveTemplate = useCallback(() => {
    if (!draft) return;
    const name = window.prompt("Name this look", "My template")?.trim();
    if (!name) return;
    void fetch("/api/templates", {
      method: "POST",
      headers: workspaceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name, theme: draft }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((json: { template: SavedTemplate }) =>
        setSaved((list) => [json.template, ...list]),
      )
      .catch(() => {});
  }, [draft]);

  const removeTemplate = useCallback((id: string) => {
    setSaved((list) => list.filter((t) => t.id !== id));
    void fetch(`/api/templates?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: workspaceHeaders(),
    }).catch(() => {});
  }, []);

  // Seed from whatever the viewer actually loaded, so the panel opens showing
  // the book's real state rather than a guess at it. The live theme crosses an
  // untyped boundary, so validate rather than assert — a book carrying a
  // palette name we no longer ship should fall back, not crash the panel.
  useEffect(() => {
    if (!open || draft) return;
    const theme = window.flipbook?.theme;
    const palette = asPalette(theme?.palette);
    setDraft({
      effect: asEffect(theme?.effect),
      controls: { ...(theme?.controls ?? {}) },
      palette,
      typePair: asTypePair(theme?.typePair),
      accent: theme?.accent ?? PALETTES[palette].accent,
      typeScale: theme?.typeScale ?? 1,
    });
  }, [open, draft]);

  const apply = useCallback(
    (patch: Partial<Draft>) => {
      setDraft((current) => {
        if (!current) return current;
        const next = { ...current, ...patch };
        window.flipbook?.setTheme(next);

        // Debounced: dragging the type-scale slider would otherwise write on
        // every pixel of travel.
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => {
          setSaving(true);
          void fetch(`/api/books/${slug}/theme`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(next),
          })
            .catch(() => {})
            .finally(() => setSaving(false));
        }, 400);

        return next;
      });
    },
    [slug],
  );

  const usePreset = useCallback(
    (id: string) => {
      const preset = PRESETS.find((p) => p.id === id);
      if (!preset) return;
      apply({
        preset: id,
        palette: preset.palette,
        typePair: preset.typePair,
        accent: preset.accent,
        typeScale: preset.typeScale,
      });
    },
    [apply],
  );

  if (!open) {
    return (
      <button className="ghost" type="button" onClick={() => setOpen(true)}>
        Design
      </button>
    );
  }

  return (
    <aside className="design">
      <div className="design__head">
        <h2>Design</h2>
        <span className="design__state">{saving ? "Saving…" : "Saved"}</span>
        <button
          className="design__close"
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close design panel"
        >
          ✕
        </button>
      </div>

      <section className="design__group">
        <h3>Presets</h3>
        <div className="design__presets">
          {PRESETS.map((preset) => {
            const tokens = PALETTES[preset.palette];
            const active = draft?.palette === preset.palette && draft?.typePair === preset.typePair;
            return (
              <button
                key={preset.id}
                type="button"
                className={`preset${active ? " is-active" : ""}`}
                onClick={() => usePreset(preset.id)}
              >
                <span className="preset__swatches" aria-hidden="true">
                  <i style={{ background: tokens.stage }} />
                  <i style={{ background: tokens.paper }} />
                  <i style={{ background: tokens.desk }} />
                  <i style={{ background: preset.accent }} />
                </span>
                <span className="preset__name">{preset.name}</span>
                <span className="preset__note">{preset.note}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="design__group">
        <h3>
          Saved looks
          <button className="design__save" type="button" onClick={saveTemplate}>
            Save current
          </button>
        </h3>
        {saved.length === 0 ? (
          <p className="design__hint">
            Save a palette, typeface and effect together, then reuse it across a
            whole catalogue.
          </p>
        ) : (
          <div className="design__stack">
            {saved.map((template) => (
              <div key={template.id} className="saved">
                <button
                  type="button"
                  className="saved__apply"
                  onClick={() => apply(template.theme as Partial<Draft>)}
                >
                  {template.name}
                </button>
                <button
                  type="button"
                  className="saved__remove"
                  aria-label={`Delete ${template.name}`}
                  onClick={() => removeTemplate(template.id)}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="design__group">
        <h3>Page effect</h3>
        <div className="design__stack">
          {EFFECTS.map(([effect, label, note]) => (
            <button
              key={effect}
              type="button"
              className={`option option--effect${draft?.effect === effect ? " is-active" : ""}`}
              onClick={() => apply({ effect })}
            >
              <span>{label}</span>
              <em>{note}</em>
            </button>
          ))}
        </div>
      </section>

      <section className="design__group">
        <h3>Palette</h3>
        <div className="design__row">
          {(Object.keys(PALETTES) as PaletteName[]).map((name) => (
            <button
              key={name}
              type="button"
              title={name}
              aria-label={name}
              className={`dot${draft?.palette === name ? " is-active" : ""}`}
              // Split, because paper and accent are what actually differ between
              // palettes — every stage is near-black, so a stage-coloured dot
              // would make all five look identical.
              style={{
                background: `linear-gradient(135deg, ${PALETTES[name].paper} 50%, ${PALETTES[name].accent} 50%)`,
              }}
              onClick={() => apply({ palette: name, accent: PALETTES[name].accent })}
            />
          ))}
        </div>
      </section>

      <section className="design__group">
        <h3>Typeface</h3>
        <div className="design__stack">
          {(Object.keys(TYPE_LABELS) as TypePairName[]).map((pair) => (
            <button
              key={pair}
              type="button"
              className={`option${draft?.typePair === pair ? " is-active" : ""}`}
              onClick={() => apply({ typePair: pair })}
            >
              {TYPE_LABELS[pair]}
            </button>
          ))}
        </div>
      </section>

      <section className="design__group">
        <h3>
          Type scale <span>{Math.round((draft?.typeScale ?? 1) * 100)}%</span>
        </h3>
        <input
          type="range"
          min={80}
          max={130}
          step={2}
          value={Math.round((draft?.typeScale ?? 1) * 100)}
          onChange={(event) => apply({ typeScale: Number(event.target.value) / 100 })}
        />
      </section>

      <section className="design__group">
        <h3>Reader controls</h3>
        <div className="design__toggles">
          {(Object.keys(CONTROL_LABELS) as ControlName[]).map((name) => {
            // Absent means "not published yet", which the API resolves to the
            // contract default — so an unset flag must not render as off.
            const on = name === "sound"
              ? draft?.controls?.[name] === true
              : draft?.controls?.[name] !== false;
            return (
              <button
                key={name}
                type="button"
                role="switch"
                aria-checked={on}
                className={`toggle${on ? " is-on" : ""}`}
                onClick={() =>
                  apply({ controls: { ...(draft?.controls ?? {}), [name]: !on } })
                }
              >
                <span>{CONTROL_LABELS[name]}</span>
                <i aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </section>

      <section className="design__group">
        <h3>Accent</h3>
        <input
          type="color"
          value={draft?.accent ?? "#8a7365"}
          onChange={(event) => apply({ accent: event.target.value })}
        />
      </section>
    </aside>
  );
}
