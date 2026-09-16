# Quire — Product Spec

A PDF-to-flipbook platform. Own engine, own assets, own hosting.
Competitive reference: a leading commercial flipbook product (studied for UX/product
decisions, not code). Named nowhere in this repo on purpose — what matters is the
behaviour, and the behaviour is written down here.

---

## 1. Product principles

These are the decisions the reference product got right. They're worth copying deliberately.

### 1.1 Zero-friction entry
Drop a PDF on the landing page. No signup. Get a live URL in seconds.
Account creation is deferred until the user wants to *keep* or *manage* the book.

This is the primary growth mechanic. Anonymous books get a 7-day TTL and a
"claim this flipbook" banner. Build this before building auth.

### 1.2 The URL is the product
The deliverable is not a file — it's a link that renders beautifully when pasted
anywhere. Consequences:

- Short slugs: `/b/{8-char-id}`
- Per-book OG image generation is **core**, not polish
- oEmbed endpoint from day one → auto-embeds in Notion, WordPress, Slack, Medium
- QR code generation per book

### 1.3 Templates, not settings panels
Style one book, save it as a template, apply to every future conversion.
Far better than reconfiguring each upload. A template is just a named JSON blob
of theme options with a stable id.

### 1.4 Effects are named presets, not parameters
Ship a small set of named vibes. Never expose physics sliders.

`magazine` · `book` · `album` · `notebook` · `slideshow` · `cards` · `coverflow` · `onepage`

### 1.5 Gate on identity, never on core conversion
Conversion stays free forever. Paid tiers unlock *branding and identity*:
logo, white-label, custom domain, lead capture, analytics. That's what
businesses actually pay for, and it keeps the free tier a real funnel.

### 1.6 Collections
Group books into a "shelf" with its own URL. Cheap to build, turns a
single-document tool into a publication platform.

### 1.7 Integrate, don't absorb
Lead capture fires a webhook. We are not a CRM. Correct scope.

---

## 2. Where to beat them

Ranked by opportunity.

| Gap | Why it matters | Our approach |
|---|---|---|
| **Mobile** | Their most consistent review complaint. A 2-page spread is unreadable on a phone. | Auto-switch to single-page portrait under a breakpoint. Primary gesture is swipe, not curl. Design mobile-first, not as a fallback. |
| **Accessibility** | A canvas flipbook is invisible to screen readers. | Keep a real positioned text layer over every page. Free from ingest. Also gives us selection + copy. |
| **Full-text search** | Falls out of the text layer for free. | Client-side index for <100pp, server-side beyond. |
| **Analytics API** | Theirs is dashboard-only. | Expose per-page dwell + events over REST from day one. |
| **Load time** | Big books are slow to first paint. | AVIF/WebP, ±2 page prefetch window, LQIP blur placeholder, first spread inlined. |

---

## 3. Architecture

```
Upload (drag/drop, no auth)
  → object storage (source PDF)
  → enqueue render job
        │
Render worker  (pdfium/mupdf + sharp)
  ├─ pages/{n}.{thumb|screen|zoom}.avif   → CDN
  ├─ text layer (per-page positioned spans)
  ├─ link annotations (rects + targets)
  ├─ outline → TOC
  └─ manifest.json
        │
Viewer bundle  (standalone TS, zero framework deps, ~24kb over the wire)
  ← fetches manifest, lazy-loads pages ±2
        │
/b/{slug}  ·  /embed/{slug}  ·  /oembed  ·  /og/{slug}.png
```

**Hard rule:** the viewer is its own package with no dependency on the dashboard
framework. It gets iframed into other people's sites. Everything it needs comes
from one `manifest.json`.

**The size figure above is transfer size, and it used to be a raw one.** That change matters
more than it looks. This line read `~50kb` for most of the project's life, `build.mjs` prints
a raw minified number, and the two were compared to each other — so when the 3D page curl took
the raw bundle to 84.3kb it was reported as blowing a budget by 68%. It never blew anything.
Nobody downloads raw bytes. Measured:

```
viewer bundle   raw 81.7kb   gzip 27.3kb   brotli 24.1kb
  of which curl raw 23.8kb   gzip  8.3kb   brotli  7.5kb
```

Those figures fell slightly when the DOM page layer and the 2D fold were deleted — a removal should
move a bundle down, and it did.

Half the old number, over the wire, *including* the curl. And against what a first load actually
costs — 89kb for the bundle, the stylesheet, a 35kb manifest and the two page images — the whole
3D renderer is 8.4% of it, while the two page images alone are five times its size.

So the old `~50kb` was never a constraint anyone could trace to something a reader would feel:
one parenthetical in a diagram, no cold-load metric behind it, nothing enforcing it, and stated
in a unit that is not the one that reaches a browser. It is quoted in transfer size now so the
comparison cannot be made wrongly again. If a real budget is wanted it should be set against a
load metric and enforced by something that fails.

16.1kb was still worth recovering on the way, and was: GLSL comments live inside template
literals, so they are string content the minifier cannot reach, and `strip-glsl.mjs` removes them
on the way into the bundle. Beyond that, cutting means cutting the effect — the shadow map's
three passes are the largest single piece, and `theme.pageShadow: false` already skips them at run
time though not at download.

**Hard rule:** all rendering goes through an adapter interface
(`convert(source) → manifest`). Keeps the engine swappable.

---

## 4. Ingest pipeline

Per page, extract more than pixels:

- **Images** — 3 sizes: `thumb` ~200px, `screen` ~1600px, `zoom` ~3000px. AVIF with WebP fallback.
- **Text layer** — positioned spans. Powers search, selection, SEO, a11y.
- **Link annotations** — rects + targets. Internal page links and external URLs stay clickable.
- **Outline** — PDF bookmarks become the TOC.
- **Dimensions** — per page; books with mixed page sizes must not break layout.

Library: `@hyzyla/pdfium` (WASM PDFium, plain Node, no native deps) or the
`mupdf` npm package. Both benchmark well ahead of Poppler. `sharp` for resizing.

Rendering is minutes for a large book — always off the request path, always queued.

---

## 5. Viewer

### Phase 1
`StPageFlip` (`page-flip` on npm, MIT). Canvas + HTML modes, soft/hard pages,
portrait/landscape, mobile. Gets ~80% of the visual immediately.

### Phase 2
Custom WebGL curl: subdivide the page into a mesh, deform around a moving
cylinder driven by pointer position, plus a shadow/specular pass on the curled
region. Multi-week project. Do not start here.

### Toolbar
prev/next · page indicator (`3 / 48`, click to jump) · thumbnails drawer ·
TOC · search · zoom · fullscreen · share · download (togglable) · sound (togglable)

### Behaviors
- Keyboard: arrows, PgUp/PgDn, Home/End, `f`, `/`
- Deep links: `/b/{slug}#page=12`
- Zoom: swap to `zoom` resolution; tile only if we hit memory limits
- Mobile: single page, swipe, tap zones at edges

---

## 6. Roadmap

**Phase 1 — MVP**
Anonymous upload → render → manifest → viewer at a public slug → iframe embed.
Shippable on its own.

**Phase 2 — Useful**
Link annotations, TOC, thumbnails, zoom, text search, keyboard/touch nav,
OG images, QR, oEmbed, download/print toggles.

**Phase 3 — A business**
Accounts, billing, templates, theming, white-label, password protection,
page-view analytics, collections, custom domains.

**Phase 4 — Differentiated**
WebGL curl, interactive media overlays (video/audio/iframe hotspots),
lead-capture gates, public API, bulk conversion.

---

## 7. Open decisions

- [ ] Hosting: Next.js/Vercel vs Cloudflare Workers end-to-end
- [ ] Single-tenant or multi-tenant from day one
- [ ] Render worker placement (container vs serverless WASM)

---

## 8. Scope note

The reference product is studied here for product and UX decisions only. No use of their
assets, viewer code, or branding.
