import Link from "next/link";
import { Upload } from "@/components/Upload";
import { Reveal } from "@/components/Reveal";
import { Logo, Wordmark } from "@/components/Logo";
import { exampleSlug } from "@flipbook/core/config";

/**
 * Landing — Next Step "Modern Trust".
 *
 * Navy hero split two ways, teal trust bar, white cards on the tint, teal
 * closing band, deep-navy footer. The dropzone gets its own section because it
 * is the product, not a form.
 */
export default function Home() {
  const example = exampleSlug();

  return (
    <main className="page">
      <Reveal />

      <header className="nav">
        <div className="nav__brand">
          <Logo size={38} wordmark={21} />
        </div>
        <nav className="nav__links">
          <a href="#how">How it works</a>
          <Link href="/shelf">Shelf</Link>
          <Link href="/signin">Sign in</Link>
          <a className="btn btn--ink" href="#upload">
            Upload a PDF
          </a>
        </nav>
      </header>

      <section className="hero">
        <div className="hero__copy">
          <p className="badge">No account needed</p>
          <h1>
            Give your PDF the <em>weight of paper</em>.
          </h1>
          <p className="lede">
            Drop a file in and get a link — a real book with corners you can
            drag, text you can select, and links that still work.
          </p>
          <div className="hero__actions">
            <a className="btn btn--teal" href="#upload">
              Upload a PDF
            </a>
            {/*
              A real Quire book, not a different product.
              This pointed at `/catalogue` — the Solenne AW27 catalogue builder from
              the design handoffs, which has its own nav, its own stylesheet and
              does not use the viewer at all. "See an example" of Quire has to be
              Quire. Shown only when one is designated, because the alternative is
              guessing at somebody's private document.
            */}
            {example ? (
              <Link className="btn btn--outline-white" href={`/b/${example}`}>
                See an example
              </Link>
            ) : null}
          </div>
          <ul className="hero__trust">
            <li>Free to convert, forever</li>
            <li>Nothing to install</li>
            <li>Works on a phone</li>
          </ul>
        </div>

        <div className="hero__visual">
          <div className="shelf-fan" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
          <div className="hero__stats">
            <div>
              <b className="is-teal">8</b>
              <span>page effects</span>
            </div>
            <div>
              <b>5</b>
              <span>palettes</span>
            </div>
            <div>
              <b>1</b>
              <span>link to share</span>
            </div>
          </div>
        </div>
      </section>

      <div className="trust-bar">
        <span>Catalogues</span>
        <span>Lookbooks</span>
        <span>Board packs</span>
        <span>Reports</span>
        <span>Menus</span>
        <span>Programmes</span>
      </div>

      <section className="section section--tint" id="upload">
        <div className="section__head" data-reveal>
          <p className="eyebrow">Start here</p>
          <h2>Drop a PDF in</h2>
          <p>
            Rendering starts immediately, and the link works before it finishes.
          </p>
        </div>
        <Upload />
      </section>

      <section className="section" id="how">
        <div className="section__head" data-reveal>
          <p className="eyebrow">How it works</p>
          <h2>Three steps, no account</h2>
        </div>
        <ol className="steps">
          <li data-reveal>
            <span className="steps__num" aria-hidden="true" />
            <b>Drop it in</b>
            <span>
              Any paginated PDF. Pages are rendered one at a time, so a long
              document starts reading before it has finished.
            </span>
          </li>
          <li data-reveal>
            <span className="steps__num" aria-hidden="true" />
            <b>Make it yours</b>
            <span>
              Five palettes, three typefaces, eight page effects. Save the
              combination and reuse it across a whole catalogue.
            </span>
          </li>
          <li data-reveal>
            <span className="steps__num" aria-hidden="true" />
            <b>Send the link</b>
            <span>
              It unfurls as a card, prints, embeds in an iframe, and tells you
              which page people stopped on.
            </span>
          </li>
        </ol>
      </section>

      <section className="section section--tint">
        <div className="section__head" data-reveal>
          <p className="eyebrow">What you get</p>
          <h2>A document, not a slideshow</h2>
        </div>
        <div className="notes">
          <div data-reveal>
            <b>Reads like paper</b>
            <span>Grab a corner and pull. The crease follows your hand.</span>
          </div>
          <div data-reveal>
            <b>Still a document</b>
            <span>
              Selectable text, working links, a contents page and full-text
              search.
            </span>
          </div>
          <div data-reveal>
            <b>Yours to place</b>
            <span>
              Share the link, print it, or embed it anywhere an iframe goes.
            </span>
          </div>
        </div>
      </section>

      <section className="cta">
        <h2>Turn your next PDF into a book</h2>
        <p>No sign-up to try it. Sign in later if you want to keep a shelf.</p>
        <a className="btn" href="#upload">
          Upload a PDF
        </a>
      </section>

      <footer className="foot">
        <div className="foot__inner">
          <span className="foot__name">
            <Wordmark size={19} variant="onNavy" />
          </span>
          <span>PDF to flipbook · no account needed</span>
        </div>
      </footer>
    </main>
  );
}
