"use client";

import { useMemo, useState } from "react";
import { PALETTES, PRESETS, TYPE_PAIRS, paletteVars } from "@flipbook/core";
import { CatalogueBook } from "./Book";
import { generateCatalogue } from "./generate";
import {
  DEFAULT_CONFIG,
  LAYOUT_SEQUENCES,
  RATIO_HEIGHT,
  type CatalogueConfig,
  type LayoutStyle,
  type PageRatio,
  type Product,
} from "./types";

export function Catalogue() {
  const [config, setConfig] = useState<CatalogueConfig>(DEFAULT_CONFIG);
  const [product, setProduct] = useState<Product | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);

  // Rebuilding the page set walks every chapter and slot, so it is cached on
  // the inputs that actually change it — not on every keystroke in a brand
  // field, which only re-renders existing pages.
  const pages = useMemo(
    () => generateCatalogue(config),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.layoutStyle, config.pageCount, config.chapterCount, config.currency, config.brand.name, config.brand.season],
  );

  const set = <K extends keyof CatalogueConfig>(key: K, value: CatalogueConfig[K]) =>
    setConfig((c) => ({ ...c, [key]: value }));

  const style = {
    ...paletteVars(config.palette, config.accent),
    "--c-display": TYPE_PAIRS[config.typePair].display,
    "--c-ui": TYPE_PAIRS[config.typePair].ui,
    "--c-ts": String(config.typeScale),
    "--c-pad": `${config.margin}px`,
  } as React.CSSProperties;

  return (
    <div className="c-root" style={style}>
      <header className="c-top">
        <div className="c-top__brand">
          <span className="c-top__name">{config.brand.name}</span>
          <span className="c-top__sub">{config.brand.season}</span>
        </div>
        <button
          type="button"
          className="c-chip"
          onClick={() => setPanelOpen((open) => !open)}
        >
          {panelOpen ? "Close" : "Design"}
        </button>
      </header>

      <div className="c-body">
        <CatalogueBook pages={pages} config={config} onOpenProduct={setProduct} />
        {panelOpen && <Controls config={config} set={set} setConfig={setConfig} />}
      </div>

      {product && (
        <ProductPanel product={product} config={config} onClose={() => setProduct(null)} />
      )}
    </div>
  );
}

function Controls({
  config,
  set,
  setConfig,
}: {
  config: CatalogueConfig;
  set: <K extends keyof CatalogueConfig>(key: K, value: CatalogueConfig[K]) => void;
  setConfig: React.Dispatch<React.SetStateAction<CatalogueConfig>>;
}) {
  return (
    <aside className="c-controls">
      <section>
        <h3>Preset</h3>
        <div className="c-presets">
          {PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`c-preset${config.preset === preset.id ? " is-active" : ""}`}
              onClick={() =>
                setConfig((c) => ({
                  ...c,
                  preset: preset.id,
                  palette: preset.palette,
                  typePair: preset.typePair,
                  accent: preset.accent,
                  typeScale: preset.typeScale,
                }))
              }
            >
              <span className="c-preset__swatches" aria-hidden="true">
                <i style={{ background: PALETTES[preset.palette].desk }} />
                <i style={{ background: PALETTES[preset.palette].paper }} />
                <i style={{ background: PALETTES[preset.palette].ink }} />
                <i style={{ background: preset.accent }} />
              </span>
              {preset.name}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3>Layout</h3>
        <div className="c-seg">
          {(Object.keys(LAYOUT_SEQUENCES) as LayoutStyle[]).map((style) => (
            <button
              key={style}
              type="button"
              className={config.layoutStyle === style ? "is-active" : ""}
              onClick={() => set("layoutStyle", style)}
            >
              {style}
            </button>
          ))}
        </div>
        <p className="c-seq">{LAYOUT_SEQUENCES[config.layoutStyle].join(" · ")}</p>
      </section>

      <section>
        <h3>Page shape</h3>
        <div className="c-seg">
          {(Object.keys(RATIO_HEIGHT) as PageRatio[]).map((ratio) => (
            <button
              key={ratio}
              type="button"
              className={config.pageRatio === ratio ? "is-active" : ""}
              onClick={() => set("pageRatio", ratio)}
            >
              {ratio}
            </button>
          ))}
        </div>
      </section>

      <section>
        <h3>
          Pages <span>{config.pageCount}</span>
        </h3>
        <input
          type="range"
          min={8}
          max={60}
          step={2}
          value={config.pageCount}
          onChange={(e) => set("pageCount", Number(e.target.value))}
        />
      </section>

      <section>
        <h3>
          Chapters <span>{config.chapterCount}</span>
        </h3>
        <input
          type="range"
          min={1}
          max={4}
          step={1}
          value={config.chapterCount}
          onChange={(e) => set("chapterCount", Number(e.target.value))}
        />
      </section>

      <section>
        <h3>
          Type scale <span>{Math.round(config.typeScale * 100)}%</span>
        </h3>
        <input
          type="range"
          min={80}
          max={130}
          step={2}
          value={Math.round(config.typeScale * 100)}
          onChange={(e) => set("typeScale", Number(e.target.value) / 100)}
        />
      </section>

      <section>
        <h3>
          Margin <span>{config.margin}px</span>
        </h3>
        <input
          type="range"
          min={20}
          max={80}
          step={2}
          value={config.margin}
          onChange={(e) => set("margin", Number(e.target.value))}
        />
      </section>

      <section>
        <h3>Brand</h3>
        <input
          className="c-text"
          value={config.brand.name}
          onChange={(e) => setConfig((c) => ({ ...c, brand: { ...c.brand, name: e.target.value } }))}
        />
        <input
          className="c-text"
          value={config.brand.titleTop}
          onChange={(e) =>
            setConfig((c) => ({ ...c, brand: { ...c.brand, titleTop: e.target.value } }))
          }
        />
        <input
          className="c-text"
          value={config.brand.titleBottom}
          onChange={(e) =>
            setConfig((c) => ({ ...c, brand: { ...c.brand, titleBottom: e.target.value } }))
          }
        />
      </section>

      <section>
        <h3>Elements</h3>
        <label className="c-check">
          <input
            type="checkbox"
            checked={config.showPrices}
            onChange={(e) => set("showPrices", e.target.checked)}
          />
          Show prices
        </label>
        <label className="c-check">
          <input
            type="checkbox"
            checked={config.showFooter}
            onChange={(e) => set("showFooter", e.target.checked)}
          />
          Show footer
        </label>
      </section>
    </aside>
  );
}

function ProductPanel({
  product,
  config,
  onClose,
}: {
  product: Product;
  config: CatalogueConfig;
  onClose: () => void;
}) {
  return (
    <>
      <div className="c-scrim" onClick={onClose} role="presentation" />
      <aside
        className="c-product"
        role="dialog"
        aria-label={product.name}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <div className="c-product__head">
          <span className="c-code">{product.code}</span>
          <button type="button" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="c-slot c-slot--detail">
          <span>detail shot · 4:5</span>
        </div>

        <h2 className="c-product__name">{product.name}</h2>
        <p className="c-material">{product.material}</p>
        <p className="c-product__desc">{product.description}</p>

        <div className="c-rule c-rule--ink" />

        <h4 className="c-eyebrow">COLOURWAYS</h4>
        <div className="c-colours">
          {product.colourways.map((colour) => (
            <i key={colour} style={{ background: colour }} title={colour} />
          ))}
        </div>

        <h4 className="c-eyebrow">SIZES</h4>
        <div className="c-sizes">
          {product.sizes.map((size) => (
            <button key={size} type="button">
              {size}
            </button>
          ))}
        </div>

        <div className="c-rule c-rule--ink" />

        <div className="c-product__price">
          <span>
            {config.currency}
            {product.price.toLocaleString()}
          </span>
          <span className="c-lead">{product.leadTime}</span>
        </div>

        <button type="button" className="c-cta">
          {config.ctaLabel}
        </button>

        <p className="c-foot">MADE TO ORDER IN PORTUGAL</p>
        <p className="c-foot">COMPLIMENTARY ALTERATIONS</p>
      </aside>
    </>
  );
}
