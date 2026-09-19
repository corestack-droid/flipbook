# Quire

Turns a PDF into a book you can read — corners you can drag, text you can select,
links that still work. Drop a file in, get a link.

Nothing is deployed. See **[LOCAL.md](LOCAL.md)** to run it, and
**[DEPLOY.md](DEPLOY.md)** for what deploying needs — which is now a checked list
rather than a description: `npm run preflight` reads a host's environment and says
what is wrong with it, and `npm run smoke` makes ten requests against a running
production build.

```
npm run local        # web + worker, one terminal
npm run preflight    # is this environment fit to serve?
npm run smoke        # does a production build actually serve?
docker compose up --build   # the whole stack on one machine
```

---

## The shape of it

```
packages/fold      the fold itself: geometry, gestures, one tween    1,400 lines
packages/viewer    the reader — a standalone bundle, no framework    3,400
packages/ingest    PDF → page images, text and links                   540
packages/core      the manifest contract, palettes, storage            900
packages/db        schema and the render queue                         660
apps/web           Next.js: upload, dashboard, editor, sharing      10,500
apps/worker        the render loop                                     200
```

Two processes run: the **web app** serves pages, and the **worker** rasterises
PDFs. Without the worker an upload sits at "pending" for ever, which looks like a
bug and is not — `npm run local` starts both so it cannot happen by accident.

## Decisions worth knowing before changing anything

**The manifest is the viewer's only input.** One JSON file per book describes
pages, text, links, overlays and theme. Anything that changes what a reader sees
has to be written into it — updating a database row alone changes nothing anyone
can see. Most endpoints here write twice for that reason.

**The book is a canvas.** One painter, every frame. The page images are uploaded as GPU textures
and the mesh draws them; the `.fb-page` elements still exist but nothing paints them — they are
where the browser's decoder puts the pixels a texture is uploaded from, and that is all.

This replaced a two-renderer arrangement, and the reason is worth keeping. For a while the DOM drew
a resting page and the canvas took over for the duration of a turn, which meant the two had to agree
about one frame, byte for byte, at the moment of handover. Nearly every defect of that period came
from that agreement failing rather than from the curl: a flap slot lit for a renderer that was not
drawing it, page content bleeding past a clip the mesh does not need, a fore-edge rim that broke the
pixel identity the handover depended on, an overlay composited above the canvas at ten times the
frame cost, a dimming hack to stop four pages re-rastering at the commit. None of them can occur
with one painter, and none of them was fixed individually — the condition that produced them was
removed.

**Accessibility: page content is in the DOM, and stays there while the canvas paints it.** This
section used to record the opposite, and the loss it recorded was real: `is-canvas` was applied
unconditionally and the stylesheet hid `.fb-page` and its children outright, which cost selectable
text, copy, in-page browser find, screen-reader access to page content, the PDF.js vector zoom path
and — because the same rule hid the slots seven of the eight page effects animate — most of the
effect list as well.

The fix is not an accessible text view beside the canvas, which is what this section previously
scoped. It is that hiding was the wrong mechanism for what the one-painter rule actually needs. The
text and link layers are now `visibility: visible` with `opacity: 0` at rest, so they are in the
accessibility tree, they hit-test, and a selection or `window.find` reaches them, while painting
nothing. Chrome does not paint a fully transparent subtree, and that is measured rather than
assumed: merely `visible` moved the page-edge stack's raster by 0.40% on a resting cover — four
full-height stripe columns, stable across ten captures — and `opacity: 0` returns the differing
pixel count to zero. Both layers are hidden outright while a sheet is moving, which is also the
honest hit-test rule: mid-turn the DOM slot and the mesh disagree about where the page is.

`is-canvas` is now scoped to the fold, so the non-fold effects animate real DOM again, and the GL
canvas is taken out of the way for them rather than left holding a stale frame.

`npm run a11y` asserts the page-text case on both paths now instead of skipping it — 17/17, no
exemption. It checks reachability rather than presence, via `elementFromPoint` at a span's own
centre, because spans that exist and cannot be hit-tested are the failure that mattered.

**No WebGL2 means no fold, not no book.** `CurlRenderer.create()` returns null on a refused context
or a shader that will not compile, and the reader then gets the page images as plain elements with
turns as instant swaps. It is deliberately not the old 2D fold: keeping that alive purely as a
fallback would reintroduce the two-renderer condition above. The console says so — a warning for a
machine without WebGL2, an error with the driver's compile log for a shader that failed — because a
silent absence is indistinguishable from success, and `npm run curl:live` fails hard if the fallback
is ever taken.

**The fold is a cylinder, not a reflection.** The sheet wraps around a cylinder lying on the crease
— a 64×64 mesh, per-fragment lighting, a shadow map with contact hardening — in `packages/curl`. The
crease slides toward the spine by `πR/2` so the corner lands under the finger despite the barrel
consuming `πR` of the sheet's length, clamped by the binding so a hard-dragged corner cannot tear
the page off its spine.

`packages/fold` still owns the geometry that decides *where* the crease is, and its
`geometry.ts` reflection is still exported and still tested — the cylindrical wrap is a strict
generalisation of it, identical at radius zero, and `packages/curl/src/wrap.test.ts` holds that to
1e-9. That identity is no longer load-bearing for a handover, since there is nothing to hand over
to, but it is still what makes the deformation provably a generalisation rather than a replacement.

**Three places the curl departs from its own brief, and they are marked in it.**
`WEBGL_CURL.md` is the implementation brief the renderer was built from, and it is in this repo
rather than in someone's downloads for exactly this reason: each departure is written into the
section it departs from, marked **Amended**, with the measurement that forced it. A code comment
contradicting a document nobody can find is a trap.

The three: the fore-edge rim scales with `1 − |N·V|` rather than `|N·V|` (§4), the pages in motion
are dimmed rather than hidden (§6.2), and the crease compensation is clamped by the binding rather
than re-binding against it (§3.3a). Two more sections carry findings rather than departures —
`R_MAX` was judged and kept, and §10's bundle-size instruction turns out to compare the wrong
quantity.

**One tween serves every input.** Drag, flick, keyboard, buttons and trackpad all
feed the same `requestAnimationFrame` loop in `packages/fold/src/controller.ts`,
so handing off between them cannot jump. There are deliberately no CSS transitions
on the fold.

**Turns start at a corner or along the outer edge, never in the middle.** Pressing the
middle of a page does nothing — it leaves the press for text selection and links, and it
is what lets the overlay editor take pointer events without fighting the viewer. Corners
alone were too small a target: reading a long document meant hitting a 110px circle on
every page, and a grab that misses reads as the drag being broken rather than as a miss.
The reference product turns from the middle of its outer edge as readily as from a corner — checked by
driving it — and refuses the page's middle exactly as this does.

**A PDF page is not always a book page.** Print exports carry *spreads* — one PDF
page holding the left and right leaves side by side, with a single narrow cover. Those
are cut in two at ingest, or the design's gutter ends up running down the middle of a
leaf. The decision is made from the file's own evidence (a cover that is one leaf and
interiors that are two, so the page widths come in a 1:2 ratio at equal height) rather
than from aspect ratio alone — a spread of two 0.89 leaves and a 16:9 slide are both
1.78 wide, and cutting a slide deck in half would be just as wrong as leaving a
lookbook squashed.

**Postgres is the render queue.** `FOR UPDATE SKIP LOCKED`, no broker to run.

**Anything authored lives on the book row, not only in the manifest.** Theme,
overlays, logo, soundtrack, password, email gate, contents list. The manifest is rebuilt from the
PDF on every render, so anything kept only there would be destroyed by replacing
the document or retrying a failed job. The worker merges them back in.

**The viewer bundle is an artefact, not a module.** It is iframed into other
people's sites, so it stays framework-free and is served as a plain file. Authoring
surfaces — the overlay editor, for instance — deliberately live in the app instead,
working off the DOM the viewer produces.

## Two kinds of gate, and they are not the same

- **Password** is a lock, on one condition. It gates the page, the embed, the
  manifest, the OG card and every page asset: a protected book's assets are proxied
  through the app and checked against a cookie that is an HMAC keyed by the password
  hash — so changing the password invalidates every outstanding unlock with no
  revocation list. The condition is that the app is the thing serving the assets.
  With a public bucket in front of it, R2 answers first on a domain where no cookie
  exists, and the lock covers the page but not the pages; `R2_PRIVATE=1` is what
  keeps it a lock. See DEPLOY.md.
- **Email** is a request. The pages stay on public URLs; anyone determined reads
  the book without giving an address. Everything the reader and the owner see says
  so, because a form that implies otherwise is lying about what is being agreed to.

## Tests

```
npm test
```

283 across seven suites. The fold's geometry and pagination are property-tested
(`partitions the page: flap area + base area = page area`), and the web app's tests
cover the security boundary — the URL scheme allow-list, rect bounds, password
hashing, unlock tokens, the guessing brake's ceiling and its window — plus the URL
forms people actually paste when they add a video, every one of which used to render an iframe that refused to connect. Those rules were each verified once by hand with curl; the
tests exist so it is not possible to weaken them quietly.

Verification beyond that is done against a real browser over CDP rather than a
DOM shim — several bugs in this codebase were invisible to frame-timing metrics and
only showed up when composited frames were diffed pixel by pixel. Scripts for that
are throwaway rather than committed.

## Open, and known

- **Retina frame drops mid-turn — the number that said so was measuring the wrong
  thing.** `?debug=perf` counted the gap between painted frames and called anything over
  16.7ms a dropped frame. That is right for a tween, which asks for a frame every vsync,
  and wrong for a drag, which only renders when the pointer moves — so every pause of a
  hand was reported as the renderer missing a deadline. A dragged turn read "117ms
  worst, 9 dropped" for a fold that had missed nothing.

  Tweened and dragged frames are counted apart now. On this machine at DPR 2, on a real
  GPU rather than headless: tweens hold 60fps with 0 dropped, and a drag reports only how
  far apart the pointer events were. Nothing was optimised to get there.

  The likeliest accidental cause is the spread splitting. Before it, a print export
  letterboxed every page inside a frame the wrong shape, leaving a large blurred
  placeholder visible around each one — a big region repainting under `clip-path` every
  frame. That is gone, and so is the cost.

  Headless ANGLE is not a real GPU, so this is not proof for any particular machine.
  `?debug=perf` on a book turns on a per-turn readout — frame distribution, the
  pointer-to-tween handoff, the landing, and what the browser attributed any slow frame to
  — which settles it on the display in front of you in about five seconds.

  **Measure a production build, never `npm run local`.** The dev server interleaves
  compilation and HMR with the page and they arrive as main-thread tasks of 100–250ms,
  indistinguishable from a real stall by anything except attribution. This has cost two
  separate investigations: the second one went through a CPU profiler, a timeline trace, 16
  warm turns and 8 cold DPR-2 trials before the readout named it — `task 245 · callbacks 0
  · style+layout 0`, all main thread, no fold work at all. Production was clean at 17.6ms
  first try.

  ```
  npm run build            # → apps/web/.next-prod, so a live dev server is untouched
  PORT=3001 npm run start
  npm run accept -- --url http://localhost:3001/b/<id>
  ```

  `npm run accept` drives real gestures — button, corner drag, trackpad flick with a
  momentum tail, riffling, reverse, cover and last-page boundaries — at DPR 1 and 2 on warm
  and cold caches, and judges each against the agreed bar: no reversals, one leaf per
  gesture, median inside one refresh interval, nothing over 50ms, and nothing over 100ms
  without an attribution. It refuses a dev server unless given `--allow-dev`, because
  knowing about this trap twice was not enough to avoid it a third time.

  Some cases need documents the repo does not carry. `scripts/fixture-pdf.mjs` builds a
  synthetic one of any length — 60 pages is 27KB and ingests in eight seconds:

  ```
  node scripts/fixture-pdf.mjs 60 .data/fixtures/long-60.pdf
  npm run ingest -- "$PWD/.data/fixtures/long-60.pdf" "$PWD/.data/storage"
  ```

  That prints a slug. Register it with a row — fixtures live in their own workspace, never
  a real one — and pass it as `--long`:

  ```sql
  INSERT INTO books (slug, title, filename, page_count, workspace_id, status)
  VALUES ('<slug>', 'Long 60 (fixture)', 'long-60.pdf', 60, 'accepttest001', 'ready');
  ```

  Length matters because several things scale with it and had no coverage while the longest
  document to hand was 37 pages: the page-depth strip's width and its 58-unit cap, the
  built-page pool evicting at 24 entries, and warming in a book where neither end is near.
  It also settled an argument — the reference product's copy of the same magazine has 55+ pages, and its
  thicker page stack looked like a rendering difference until ours was measured at a
  comparable length. At 60 pages our strip is 4.56% of the book's width against their
  4.01%: slightly heavier, not lighter.

  For the overlay cases, duplicate the fixture's storage directory under a second slug,
  register it, and `PUT /api/books/<slug>/overlays` for a few pages — the endpoint writes
  the manifest as well as the row, which is what the viewer reads. Pass it as `--overlaid`.
  Cases whose fixture is absent are skipped with a note rather than failed, because a
  missing fixture is a setup gap and reporting it as a defect sends someone to read the
  renderer.

  `npm run fixture:register -- --slug <slug> --pages 60 [--overlays]` does the row and the
  overlays in one step, and `.github/workflows/accept.yml` uses the same two scripts, so CI
  and a laptop set up identically.

  `npm run visual` is the third check, and the one that protects the fold's *shape*. Nine
  snapshots: the cover, an interior spread, the last leaf, a spread arrived at by turning
  back, and the fold held at p = 0.30, 0.50, 0.70, 0.88 forward and 0.50 back.

  Held at a measured progress, not screenshotted during a tween. A tween sampled at a
  wall-clock moment lands somewhere different on every machine, so its pixels cannot be
  diffed — the shot would differ because the page had travelled further, not because the fold
  changed. Progress is aimed at, read back off the reflection the renderer wrote, corrected,
  and verified; a shot that cannot be landed within 0.01 of its target fails rather than
  quietly recording a different geometry than its name claims. `--update` rewrites baselines.

  It gives up timing coverage by construction, so a real tween runs at the end and asserts
  its frame count and worst frame. Two thresholds are measured rather than chosen: a channel
  tolerance of 24, above the ~17-24 floor that WebP's YUV round trip leaves on saturated
  colour and zero on white, and a clustered-pixel rule — a differing pixel counts only when
  two of its neighbours differ too, since a geometry regression moves a connected edge while
  conversion noise is speckle. Both runs of an unchanged build come back at 0.0000%.

  **Before a release, in this order, with nothing else running.** The last rule is not
  decoration: a native acceptance run reported frames of 161ms, 177ms and 265ms and was
  published as a release measurement before anyone noticed the accessibility suite had been
  driving Chrome in another window the whole time. Re-run on a quiet machine, the worst frame
  was 24.6ms. Every one of those slow frames was attributed `task N · callbacks 0 ·
  style+layout 0` — no fold work at all, which is the signature to recognise.

  ```
  npm test && npm run typecheck
  npm run curl:probe                           # the DOM/WebGL colour handover
  npm run curl:mirror                          # the GLSL deformation against its TS twin
  npm run build && PORT=3001 npm run start     # production, .next-prod
  npm run curl:live                            # the 3D curl is actually running
  npm run visual                               # 10 snapshots, geometry
  npm run accept -- --native --gate=all        # 52 gestures, timing judged
  npm run a11y                                 # keyboard, focus, offline, reduced motion
  ```

  The first three are new with the 3D curl, and the third is the one nobody would think to
  write. `CurlRenderer.create()` returns null on anything it dislikes and the book then folds
  in 2D, silently, which is right for a reader and dangerous for a suite: a shader that fails
  to compile turns the renderer off and every other check here keeps passing. `curl:probe`
  and `curl:mirror` need no server; `curl:live` needs the production build like the rest.

  One at a time, and nothing else touching the machine — no dev server, no other browser
  automation, no build. Anything that drives a browser alongside a timing run invalidates it.

  **Two gates, because only one of them is deterministic.** Behaviour — no reversals, one
  leaf per gesture, boundary refusals, a magnified drag panning rather than turning — does
  not depend on how fast the machine is, and `--gate=behaviour` is what CI enforces. Frame
  times do depend on the machine: a shared runner is virtualised, usually has no GPU, and
  headless Chrome caps its own frame rate, so a 50ms budget enforced there fails for reasons
  nobody can act on, and a flaky gate teaches people to press re-run. `npm run accept`
  defaults to gating both and is the pre-release step, on a real machine. `--headless`
  forces behaviour-only and says so in its header.

  `clip-path` still repaints where a transform would composite, so the ceiling is
  unchanged; there is just no longer a measured problem to spend a `packages/fold`
  rewrite on.
- ~~`ensureSchema` adds columns and never alters them.~~ Fixed: it is the baseline
  now, and `packages/db/src/migrations.ts` holds an ordered list for changes it cannot
  express — altering a column, backfilling, adding a constraint to a table with rows in
  it. Each runs once inside a transaction and is recorded, so "it ran" and "it is
  recorded" cannot come apart. `npm run db:migrate` applies both.
- ~~**No accessible text view.** The book is a canvas, so no screen reader can reach page content
  and no reader can select or search it.~~ Fixed, and not the way this entry scoped it: the problem
  was never that a canvas cannot carry a text layer, it was that `is-canvas` hid one. The layers are
  transparent rather than hidden now, and `npm run a11y` asserts them on both paths — see the
  accessibility note in the decisions section. The same rule was hiding the vector zoom path and
  seven of the eight page effects.
- **Interactive overlays paint nothing.** `.fb-page__overlays` is lifted to `z-index: 5` inside a
  slot at `z-index: 2`, so it cannot clear the canvas at 4 — measured by injecting an overlay with a
  solid box, which paints **0 pixels**. Every video, iframe and audio control on a page is behind the
  render. The fix is a slot-level lift like the vector zoom's, gated on the slot actually holding
  overlays; it is a different defect from the text layer and wants its own verification pass.
- **The edge stack does not receive the curl's shadow.** The shadow map lives in the canvas and the
  stack is DOM beside it, so mid-turn the lifted leaf hangs above a stack that does not react to it —
  measured as a 70-level step at the paper's edge on a stack 47 device pixels wide. It reads as pages
  curling rather than a book opening. Scoped in `CANVAS_ONLY.md` under requirement 3.
- **No abuse handling beyond rate limits.** No virus scanning, nothing that
  notices a 128 MB file of noise.
- ~~**A faint band of page content above the paper**, left side only, about 11px tall.~~
  **Page content was painting outside the paper, and it no longer does.** Paint order was the last
  suspect standing after every DOM-level cause was eliminated, and the WebGL path replaces that
  paint path — so the two builds could be compared directly. Measured on the book and viewport it
  was reported in, differencing the strip above the paper against the same frame with the page's
  content layers hidden:

  ```
                          pre-WebGL (d55e310)   with WebGL
  edit 1470×840 DPR2      1 row, worst 15       clean      ← as reported
  view 1470×840 DPR2      2 rows, worst 48      clean
  edit 1470×840 DPR1      1 row, worst 54       clean
  edit 1360×900 DPR1      1 row, worst 21       clean
  portrait fixture        1 row, worst 8        1 row, worst 8
  ```

  `npm run curl:live` now asserts it, so it cannot come back quietly — the failure is a sub-pixel
  bleed and nobody would spot it by eye, which is how the last one went unexplained long enough to
  reach this list.

  **Two caveats, because the measurement is not quite the report.** What was there is one or two
  *device* pixel rows, spread evenly across the width; the report says about 11px and left side
  only. Either the 11px includes the book's shadow that the bleed sits inside — a first attempt at
  measuring this reported a 26px band that turned out to be exactly that shadow — or there is a
  component that needs a real window rather than CDP's device-metrics emulation. And the portrait
  fixture's last line does not move, so that residual is something else; at worst channel 8 it is
  well under the 24 that `visual.mjs` measured as its own raster noise floor.
  Magnified, it is the bottom two or three pixel rows of glyphs, cut off cleanly at the
  paper's top edge, and the content reads like a page's printed header rather than
  chrome.

  Ruled out, so nobody repeats it: every one of the 115 elements in the document was
  hidden individually and the band measured after each — only `html`, `body`, `.viewer`
  and `.viewer__book` clear it, all ancestors of everything, so no leaf element paints
  it. At the style level, the LQIP placeholder, the page images, both together, the
  sheet's box-shadow, the header scrim, the page edges and the desk shadow each fail to
  clear it. There are no stray text nodes, and the only pseudo-element in the book is
  `.fb-page::after`, a gutter gradient. Frame, inner, sheet and page all agree on
  `y 64..842`, so nothing overflows the paper — an earlier note here blamed the frame,
  which was a stale reading from before the fit was retuned.

  Element-hiding cannot see paint order, which is the remaining place to look: the
  Layers panel and paint profiler in a real DevTools session, not more of the same.
  Cosmetic, and unresolved.
