# Quire

Turns a PDF into a book you can read — corners you can drag, text you can select,
links that still work. Drop a file in, get a link.

Nothing is deployed. See **[LOCAL.md](LOCAL.md)** to run it, and
**[DEPLOY.md](DEPLOY.md)** for what deploying would need.

```
npm run local        # web + worker, one terminal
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

**Pages are real DOM, not canvas.** That is the whole point of the project: a
canvas flipbook is invisible to screen readers and unselectable. The fold clips and
reflects a live subtree, so text stays text and links stay anchors.

**The fold is 2D, not 3D.** A reflection across the perpendicular bisector of the
drag, clipped with Sutherland–Hodgman, applied as one `matrix()` and a
`clip-path`. No WebGL, no perspective. It costs paint, and that shows up on a
Retina display — see the open items below.

**One tween serves every input.** Drag, flick, keyboard, buttons and trackpad all
feed the same `requestAnimationFrame` loop in `packages/fold/src/controller.ts`,
so handing off between them cannot jump. There are deliberately no CSS transitions
on the fold.

**Turns start at a corner or along the outer edge, never in the middle.** Pressing the
middle of a page does nothing — it leaves the press for text selection and links, and it
is what lets the overlay editor take pointer events without fighting the viewer. Corners
alone were too small a target: reading a long document meant hitting a 110px circle on
every page, and a grab that misses reads as the drag being broken rather than as a miss.
Heyzine turns from the middle of its outer edge as readily as from a corner — checked by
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

- **Password** is a lock. It gates the page, the embed, the manifest, the OG card
  and every page asset. A protected book's assets are proxied through the app and
  checked against a cookie that is an HMAC keyed by the password hash — so changing
  the password invalidates every outstanding unlock with no revocation list.
- **Email** is a request. The pages stay on public URLs; anyone determined reads
  the book without giving an address. Everything the reader and the owner see says
  so, because a form that implies otherwise is lying about what is being agreed to.

## Tests

```
npm test
```

128 across nine suites. The fold's geometry and pagination are property-tested
(`partitions the page: flap area + base area = page area`), and the web app's tests
cover the security boundary — the URL scheme allow-list, rect bounds, password
hashing, unlock tokens — plus the URL forms people actually paste when they add a
video, every one of which used to render an iframe that refused to connect. Those rules were each verified once by hand with curl; the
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
  It also settled an argument — Heyzine's copy of the same magazine has 55+ pages, and its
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
  npm run build && PORT=3001 npm run start     # production, .next-prod
  npm run visual                               # 9 snapshots, geometry
  npm run accept -- --native --gate=all        # 23 gestures, timing judged
  npm run a11y                                 # keyboard, focus, offline, reduced motion
  ```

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
- **No abuse handling beyond rate limits.** No virus scanning, nothing that
  notices a 128 MB file of noise.
- **A faint band of page content above the paper**, left side only, about 11px tall.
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
