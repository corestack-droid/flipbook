"use client";

import { useState } from "react";

/**
 * Owner actions for a published book.
 *
 * Sits in the floating cluster bottom-right, clear of the viewer's own controls
 * bottom-centre. Everything except the link itself is revealed rather than
 * always on screen — most people sharing a book paste a URL and never need the
 * markup.
 *
 * The card preview is deliberately the first thing in the panel: the link is
 * the product (SPEC.md §1.2), and this is the only place anyone can see what
 * theirs actually looks like before pasting it somewhere public.
 */
export function ShareBar({
  slug,
  pageUrl,
  embedUrl,
}: {
  slug: string;
  pageUrl: string;
  embedUrl: string;
}) {
  const [copied, setCopied] = useState<"link" | "embed" | null>(null);
  const [open, setOpen] = useState(false);
  const snippet = `<iframe src="${embedUrl}" width="800" height="600" frameborder="0" allowfullscreen></iframe>`;

  const copy = async (value: string, which: "link" | "embed") => {
    await navigator.clipboard?.writeText(value).catch(() => {});
    setCopied(which);
    setTimeout(() => setCopied(null), 1600);
  };

  return (
    <>
      <button className="ghost" type="button" onClick={() => void copy(pageUrl, "link")}>
        {copied === "link" ? "Copied" : "Copy link"}
      </button>
      <button
        className={`ghost${open ? " is-on" : ""}`}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        Share
      </button>

      {open ? (
        <div className="share-panel">
          <section>
            <h3>How the link unfurls</h3>
            {/* Plain <img>: next/image would optimise a route that is already a
                cached, fixed-size PNG. */}
            <img className="share-panel__card" src={`/og/${slug}.png`} alt="" />
          </section>

          <section className="share-panel__row">
            <div>
              <h3>Point print at it</h3>
              <p className="share-panel__note">
                Transparent SVG. Scales to any size without going fuzzy.
              </p>
              <a className="share-panel__link" href={`/qr/${slug}.svg`} download>
                Download SVG
              </a>
            </div>
            {/* Dark ink on a light plate, never inverted. Most scanners
                require dark modules on a light field, so tinting it to suit a
                dark panel would look right and fail to scan. */}
            <span className="share-panel__qr">
              <img
                src={`/qr/${slug}.svg`}
                alt="QR code linking to this book"
                width={92}
                height={92}
              />
            </span>
          </section>

          <section>
            <h3>Paste this into your page</h3>
            <code>{snippet}</code>
            <button className="btn" type="button" onClick={() => void copy(snippet, "embed")}>
              {copied === "embed" ? "Copied" : "Copy embed code"}
            </button>
          </section>
        </div>
      ) : null}
    </>
  );
}
