# Flipbook — Product Spec

A PDF-to-flipbook platform. Own engine, own assets, own hosting.
Competitive reference: Heyzine (studied for UX/product decisions, not code).

---

## 1. Product principles

These are the decisions Heyzine got right. They're worth copying deliberately.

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
Viewer bundle  (standalone TS, zero framework deps, ~50kb)
  ← fetches manifest, lazy-loads pages ±2
        │
/b/{slug}  ·  /embed/{slug}  ·  /oembed  ·  /og/{slug}.png
```

**Hard rule:** the viewer is its own package with no dependency on the dashboard
framework. It gets iframed into other people's sites. Everything it needs comes
from one `manifest.json`.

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

Heyzine is studied here for product and UX decisions only. No use of their
assets, viewer code, or branding.
