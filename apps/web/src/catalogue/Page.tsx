import type { CataloguePage, CatalogueConfig, Product } from "./types";

/**
 * One page. Pure presentation — takes data and config, holds no state.
 *
 * Rendered up to five times at once in book mode (left, right, the page
 * revealed under the fold, the folded flap, plus every thumbnail), so it must
 * stay cheap and memoisable.
 *
 * Imagery is deliberately placeholder: a diagonally striped block naming what
 * belongs there. Real photography replaces these; nothing else changes.
 */

function Slot({ label, className = "" }: { label: string; className?: string }) {
  return (
    <div className={`c-slot ${className}`}>
      <span>{label}</span>
    </div>
  );
}

function money(product: Product, config: CatalogueConfig): string {
  return `${config.currency}${product.price.toLocaleString()}`;
}

function Footer({ page, config }: { page: CataloguePage; config: CatalogueConfig }) {
  if (!config.showFooter) return null;
  return (
    <div className="c-footer">
      <span>{page.chapter ?? config.brand.name}</span>
      <span>{String(page.n).padStart(2, "0")}</span>
    </div>
  );
}

export function CataloguePageView({
  page,
  config,
  onOpenProduct,
}: {
  page: CataloguePage;
  config: CatalogueConfig;
  onOpenProduct: (product: Product) => void;
}) {
  const pad = { padding: `${config.margin}px` };

  switch (page.type) {
    case "cover":
      return (
        <div className="c-page c-cover">
          <div className="c-cover__head">
            <span className="c-wordmark">{config.brand.name}</span>
            <span className="c-est">EST. MMXIV</span>
          </div>
          <Slot label="COVER IMAGE" className="c-slot--cover" />
          <div className="c-rule" />
          <h1 className="c-cover__title">
            {config.brand.titleTop}
            <br />
            <em>{config.brand.titleBottom}</em>
          </h1>
          <p className="c-season">{config.brand.season}</p>
        </div>
      );

    case "statement":
      return (
        <div className="c-page c-statement">
          <p className="c-eyebrow">{page.chapter}</p>
          <p className="c-statement__body">{page.intro}</p>
          <div className="c-rule c-rule--accent" />
          <p className="c-signoff">{config.brand.season}</p>
          <Footer page={page} config={config} />
        </div>
      );

    case "quote":
      return (
        <div className="c-page c-quote" style={pad}>
          <blockquote>{page.quote}</blockquote>
          <p className="c-attribution">{page.attribution}</p>
          <Footer page={page} config={config} />
        </div>
      );

    case "contents":
      return (
        <div className="c-page c-contents" style={pad}>
          <h2 className="c-display">Contents</h2>
          <div className="c-rule c-rule--ink" />
          <ul className="c-toc">
            {page.rows?.map((row) => (
              <li key={row.num}>
                <span className="c-numeral">{row.num}</span>
                <span className="c-toc__title">{row.title}</span>
                <span className="c-leader" />
                <span className="c-toc__page">{row.page ?? "—"}</span>
              </li>
            ))}
          </ul>
          <Footer page={page} config={config} />
        </div>
      );

    case "chapter":
      return (
        <div className="c-page c-chapter">
          <div className="c-chapter__head" style={pad}>
            <span className="c-chapter__numeral">{page.numeral}</span>
            <p className="c-eyebrow">{page.chapter}</p>
            <p className="c-chapter__intro">{page.intro}</p>
          </div>
          <Slot label="CHAPTER IMAGE · 3:2" className="c-slot--chapter" />
          <Footer page={page} config={config} />
        </div>
      );

    case "video":
      return (
        <div className="c-page c-video">
          <div className="c-film">
            <span className="c-play" aria-hidden="true" />
            <span className="c-film__label">FILM · 4:5</span>
          </div>
          <div className="c-video__caption" style={{ padding: config.margin }}>
            <p className="c-eyebrow c-eyebrow--accent">MOTION</p>
            <h3 className="c-display">{page.title}</h3>
            <p className="c-body-italic">{page.intro}</p>
          </div>
          <Footer page={page} config={config} />
        </div>
      );

    case "index":
      return (
        <div className="c-page c-index" style={pad}>
          <h2 className="c-display c-index__title">{page.title}</h2>
          <ul className="c-index__list">
            {page.products?.map((product) => (
              <li key={product.code}>
                <button type="button" onClick={() => onOpenProduct(product)}>
                  <span className="c-code">{product.code}</span>
                  <span className="c-index__name">{product.name}</span>
                  {config.showPrices && (
                    <span className="c-index__price">{money(product, config)}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
          <Footer page={page} config={config} />
        </div>
      );

    case "credits":
      return (
        <div className="c-page c-credits" style={pad}>
          <h2 className="c-display">{page.title}</h2>
          <div className="c-rule c-rule--ink" />
          <dl className="c-credits__list">
            {page.rows?.map((row) => (
              <div key={row.num}>
                <dt>{row.num}</dt>
                <dd>{row.title}</dd>
              </div>
            ))}
          </dl>
          <Footer page={page} config={config} />
        </div>
      );

    case "back":
      return (
        <div className="c-page c-back">
          <span className="c-wordmark c-wordmark--wide">{config.brand.name}</span>
          <div className="c-rule c-rule--short" />
          <p className="c-body-italic">
            {config.brand.addr1}
            <br />
            {config.brand.addr2}
            <br />
            {config.brand.site}
          </p>
          <p className="c-colophon">{config.brand.colophon}</p>
        </div>
      );

    case "products":
      return (
        <ProductsPage
          page={page}
          config={config}
          onOpenProduct={onOpenProduct}
          pad={pad}
        />
      );

    default:
      return <div className="c-page" />;
  }
}

function ProductsPage({
  page,
  config,
  onOpenProduct,
  pad,
}: {
  page: CataloguePage;
  config: CatalogueConfig;
  onOpenProduct: (product: Product) => void;
  pad: { padding: string };
}) {
  const products = page.products ?? [];
  const price = (p: Product) => (config.showPrices ? money(p, config) : null);

  switch (page.slot) {
    case "hero": {
      const [p] = products;
      return (
        <div className="c-page c-hero">
          <Slot label="product shot · 4:5" className="c-slot--fill" />
          <div className="c-hero__meta" style={pad}>
            <span className="c-code">{p?.code}</span>
            <h3 className="c-display c-hero__name">{p?.name}</h3>
            <p className="c-material">{p?.material}</p>
            {price(p) && <p className="c-price">{price(p)}</p>}
            <button type="button" className="c-details" onClick={() => p && onOpenProduct(p)}>
              {config.detailLabel}
            </button>
          </div>
          <Footer page={page} config={config} />
        </div>
      );
    }

    case "bleed": {
      const [p] = products;
      return (
        <div className="c-page c-bleed">
          <Slot label="FULL BLEED · 4:5" className="c-slot--bleed" />
          <button type="button" className="c-bleed__caption" onClick={() => p && onOpenProduct(p)}>
            <span className="c-code c-code--light">{p?.code}</span>
            <span className="c-bleed__name">{p?.name}</span>
            {price(p) && <span className="c-bleed__price">{price(p)}</span>}
          </button>
          <Footer page={page} config={config} />
        </div>
      );
    }

    case "collage":
      return (
        <div className="c-page c-collage">
          <p className="c-eyebrow c-collage__label">{page.chapter}</p>
          {products.map((p, i) => (
            <button
              key={`${p.code}-${i}`}
              type="button"
              className={`c-tile c-tile--${i + 1}`}
              onClick={() => onOpenProduct(p)}
            >
              <Slot label="product shot · 4:5" />
              <span className="c-tile__caption">
                <span className="c-tile__name">{p.name}</span>
                {price(p) && <span className="c-tile__price">{price(p)}</span>}
              </span>
            </button>
          ))}
          <Footer page={page} config={config} />
        </div>
      );

    case "grid6":
      return (
        <div className="c-page c-grid6" style={pad}>
          <ul>
            {products.map((p, i) => (
              <li key={`${p.code}-${i}`}>
                <button type="button" onClick={() => onOpenProduct(p)}>
                  <Slot label="4:5" className="c-slot--thumb" />
                  <span className="c-grid6__text">
                    <span className="c-code">{p.code}</span>
                    <span className="c-grid6__name">{p.name}</span>
                    {price(p) && <span className="c-grid6__price">{price(p)}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <Footer page={page} config={config} />
        </div>
      );

    case "quad":
      return (
        <div className="c-page c-quad" style={pad}>
          <ul>
            {products.map((p, i) => (
              <li key={`${p.code}-${i}`}>
                <button type="button" onClick={() => onOpenProduct(p)}>
                  <Slot label="4:5" />
                  <span className="c-quad__name">{p.name}</span>
                  {price(p) && <span className="c-quad__price">{price(p)}</span>}
                </button>
              </li>
            ))}
          </ul>
          <Footer page={page} config={config} />
        </div>
      );

    case "duo":
    default:
      return (
        <div className="c-page c-duo" style={pad}>
          <ul>
            {products.map((p, i) => (
              <li key={`${p.code}-${i}`}>
                <button type="button" onClick={() => onOpenProduct(p)}>
                  <Slot label="product shot · 4:5" />
                  <span className="c-duo__name">{p.name}</span>
                  <span className="c-material">{p.material}</span>
                  {price(p) && <span className="c-duo__price">{price(p)}</span>}
                </button>
              </li>
            ))}
          </ul>
          <Footer page={page} config={config} />
        </div>
      );
  }
}
