# Changelog

## v0.1.0 — first stable animation baseline

The page turn is the product, and this is the release where its behaviour stopped being a
matter of opinion. Every claim below has a command that checks it.

### Fixed

**The page landed 116px short and teleported the rest.** The turn stopped at `p = 0.93` and
committed there, on a recorded belief that nothing was visible past that point. It was not
true: the folded sheet's far edge was still 7% of a page width from rest, and the page it
covered still showed a strip of the spread being left behind. Measured by reading the
reflection the renderer wrote, frame by frame, the turn was cut off after 417ms of a 700ms
tween while the edge was still travelling 20px per frame. Turns now run to completion — 43
frames, worst 18ms, landing gap 0.0px.

**A trackpad's momentum turned the page back.** A swipe keeps delivering events for a few
hundred milliseconds after the fingers lift, and their horizontal sign can flip. Those events
cancelled the running tween and drove a fold the other way, leaving the reader on the spread
they had just left. Reported as pages returning to the previous one.

**Then one flick turned two pages.** The first fix let the tail queue a turn instead, and real
momentum mostly continues in the *same* direction and outlasts the gesture's idle deadline.
Two rules now: a gesture is recognised by acceleration, because momentum only ever decays;
and a gesture may act once, because a flick whose first event queues a turn is still
delivering events when that turn ends. Six flicks turn six pages at cadences from 180ms to
1100ms.

**Dragging only worked from a 110px corner.** A 44px band along the outer edge grabs at any
height now, pivoting on the nearer corner, with the middle of the page left free for text and
links. Checked against the reference product, which behaves the same way.

**The middle of the book settled a moment after the rest.** Warming built up to four pages
synchronously on the commit frame — the least affordable frame in the interaction. It runs at
idle now, and the landing costs 0.9–4.3ms.

**A magnified drag now pans instead of doing nothing.** It always had, but only where the
press missed a link; hotspots stop propagation so a press on one turns no page and pans no
book. Behaviour unchanged, now covered.

### Added

**Reduced motion is honoured.** When `prefers-reduced-motion: reduce` is set, every animation
in the controller collapses to a single frame: the turn, the queued-turn floor, a released
drag, the spring-back, the wheel settle and the corner peel. The page still turns — measured
at 31–40ms from key press to page change, against 727ms before — it simply does not travel.
`flipMs` is untouched, so nobody who has not asked for less motion gets a different book.

**`npm run accept`** — 23 gestures against a production build: button, corner drag, trackpad
flick with a momentum tail, riffling, reverse, cover and last-page boundaries, a 60-page
document, overlays on and off, and zoom. Judged on no reversals, one leaf per gesture,
boundary refusals, median inside one refresh interval, and nothing over 50ms.

**`npm run visual`** — nine snapshots with the fold held at measured progress (0.30, 0.50,
0.70, 0.88 forward, 0.50 back) plus four settled layouts, and a real tween beside them so
timing coverage is not traded away.

**`npm run a11y`** — arrow, page, home and end keys; Tab reachability with every stop named
and ringed; accessible names in the AX tree; a selectable text layer; reduced motion; and
offline survival once a spread is warmed. 17/17.

**`npm run fixture:pdf` / `fixture:register`** — a synthetic document of any length, because
several behaviours scale with page count and the longest document to hand had 37 pages.

### Measured

On this machine's own Retina panel (2560×1664, `devicePixelRatio` 2), production build, quiet
machine, `--native --gate=all`:

| | |
|---|---|
| cases | 23, all passing |
| worst frame, whole matrix | **26.7ms** (a second quiet run: 24.6ms) |
| median frame | 16.7ms |
| dropped frames | 0 |
| landing | 0.9–4.3ms |
| reduced-motion turn | 31–40ms |
| visual snapshots | 9/9 at 0.0000% |
| unit tests | 144 |

The release run measured 26.7ms, not the 24.6ms of the run before it. Both were quiet, both
are under the 50ms budget, and the spread between two identical runs on the same machine is
the honest precision of this measurement — a single figure would imply more than there is.

### Since the tag

**The editor's dialogs no longer reset to their first tab.** `Row` was declared inside the
`Editor` component, so every render gave it a new function identity — which React treats as an
unmount and a fresh mount, not a re-render. Saving anything tore down every row, took the
portalled dialog with it, and reset the active tab to Image. The flicker was the remount, and
the same mechanism was discarding focus and scroll position in every panel on every keystroke.

**"None" is a white stage.** It used to clear the stage picture and leave the palette's own
near-black room, which is deliberate — a page needs somewhere darker than itself to be lit
against — and is not what the word says. The dark room remains one click away as Studio.

**Five settings for the paper itself.** Page depth, page edges, page shadow, rounded corners
and centring a lone page were labels on the reference product and nothing here, and the Page
effect panel now carries all five. Depth is the block of leaves at the fore edge; edges
resolve that block into individual sheets rather than one solid edge; shadow is everything the
paper casts, including the page in flight and the block's own; corners round the silhouette
that casts the shadow, and the clip the pages sit in, or a square page image would paint
straight over the corner the paper just rounded.

Every default is the book as it was drawn before it was a setting, corners included, so the
switches are readable off a stored theme without changing one: the viewer reads them as
`!== false` and each class in the stylesheet takes something away rather than granting it.
The ten fold baselines match at 0.0000%, which is the check that claim gets.

Centring is the odd one out and is gated in the geometry rather than in CSS — `#centreAt`
answers 0 and the interpolation across a turn, the pointer mapping and the scroll centring all
read through it, so none of them needed to know. It is also the only one of the five that
re-measures the book, which `setTheme` now does.

**The page turn is 3D.** The sheet wraps around a cylinder lying on the crease rather than
reflecting across it — a 64×64 mesh, per-fragment lighting, and a shadow map that sweeps a soft
shadow across the page beneath and tightens it where the paper touches down. The highlight now
travels across the curl because the surface moves through the light, where the old gloss was a
fixed gradient that rotated with the sheet. `packages/curl`, and `theme.curlMode` chooses how
much of the frame it owns.

The flat fold's *geometry* is still here and still tested, and it is not a stub arrangement: the
curl radius runs to zero at both ends of every turn, and at radius zero the cylindrical wrap
**is** the old reflection — the same expression, held to 1e-9 by a property test. What is gone is
the renderer that drew it. This paragraph used to say the flat fold was what a machine without
WebGL2 gets; since the canvas became the only painter, no WebGL2 means no fold at all — the page
images sit there and a turn is a swap, and `warnNoContext` says so in the console. So the canvas can appear when a gesture starts and vanish when it commits
without a flash, which `npm run curl:probe` measures at worst-channel 2 of 255 and zero
clustered pixels against the DOM page it replaces.

Four things were got wrong on the way and are worth knowing, because each was invisible in a
screenshot:

- **No depth test.** Every vertex leaves the shader at the same depth, so there seemed to be
  nothing to sort. A curled sheet folds back over itself, so one draw call covers the same pixel
  three times, and the winner was whichever triangle came later in the index buffer — the fold
  tore into a comb of alternating teeth.
- **Lighting a page that was already lit.** The page images are photographs of flat, lit paper.
  Shading them absolutely darkened every resting page by 16%, which is four times the shift
  that was once reported as a page that "stops rather than lands". The shading is relative to a
  flat page now, so a page at rest is exactly its own pixels.
- **A cast shadow at full strength**, because its strength constant was defined and never used.
  A fully occluded pixel went to black.
- **Overlays hidden on every turn.** Correct under `"always"`, where the canvas owns the frame;
  redundant under `"in-flight"`, where the slot is already dimmed — and toggling visibility on a
  layer holding an iframe cost a composite. `npm run accept`'s "overlays on · DPR1" case went
  from 25ms to 434ms with one CSS rule left unscoped.

**A blank white page was left behind after every turn**, one page-width to the right of the book,
with a faint striped trace of page edges beside it. Two rules were cancelling each other out and
one of them stopped: `#syncStructure` lit the flap slot to full opacity whenever a fold was in
progress, without asking whether the WebGL renderer existed — and under WebGL `#paintFold`
deliberately stops writing the flap's clip path and transform, because the mesh needs neither. So
the slot held an unclipped, unpositioned page of `--fb-paper` at whatever translate was last
written. What hid it was a *different* class on a *different* element toggled in a *different*
method behind a *different* key; the two could disagree, and on the frames where they did, the
rectangle appeared. The flap now lights up only for the renderer that draws it, and the class
toggles no longer sit behind a guard that exists to skip texture work.

**The curled corner tracks the finger again.** Conserving arc length costs the corner `πR` of
travel — 27% of a page width at the peak radius — because the sheet spends that much of its length
going around the barrel. The crease is now slid toward the spine by `πR/2`, which lands the corner
exactly on the pointer and, unlike nudging the pointer itself, does not rotate the crease: the
normal comes from `normalize(O − P)`, so moving `P` would leave the renderer folding around a
different line from the one the controller measures progress against.

Clamped by the binding, which is not optional. `bind()` returns the furthest fold that keeps the
sheet on its spine, so a hard-dragged corner arrives with its crease sitting exactly on that limit
— and the unclamped shift pushed it over on 75.8% of 9087 sampled drags, by up to 74.8 units,
which is the page flying off the book. Every gesture that synthesises its corner — buttons, keys,
flicks, riffles, the visual suite — now has no lag at all. Free-hand drags improve from a median
122.5u to 79.8u, and where the clamp bites the remaining lag is physically correct: a bound sheet
at its limit has no spare length, and curling consumes more of it than lying flat.

**Page textures now retry until they arrive.** Warming them once at load looked like enough and
was not — the page images are still downloading at that point, an undecoded image is skipped, and
nothing asked again until the next commit. The textures were landing three to four seconds after
load purely by luck, off a stray `ResizeObserver` callback, and a reader who dragged before then
got a spread of blank paper. On a slow connection they would have got several.

**The bundle did not blow its budget, and the budget was not a budget.** This was first reported
as 84kb against a 50kb ceiling — a 68% overrun — and that comparison was wrong on both sides.
`build.mjs` prints raw minified bytes and SPEC.md quoted raw minified bytes, but a reader
downloads neither: the whole viewer is **24.9kb brotli, curl included**, which is half the old
figure. The 3D renderer adds 7.5kb over the wire, 8.4% of an 89kb first load, against two page
images that are five times its size. The old `~50kb` was one parenthetical in an architecture
diagram with no metric behind it and nothing enforcing it. SPEC.md now quotes transfer size so
the comparison cannot be made wrongly again.

16kb was still worth recovering and was: GLSL comments live inside template literals, so they are
string content the minifier cannot reach, and they are stripped on the way into the bundle.

**`flick · DPR2 · cold` stopped failing, and probably not by luck.** It failed once, then passed
twice at 52/52. The tempting label is flaky, but there is a mechanism: the flap bug above left a
full-page, unclipped `--fb-paper` layer at z-index 3 carrying a `drop-shadow` filter, composited on
every frame of every turn. Removing that removes real per-frame work, and a cold-cache flick is
where the least headroom was. Not proven — that would need the old build back — but a concrete
cause beats a shrug, and it is recorded here so the next person does not re-diagnose it as noise.

**The faint band above the paper is gone**, and it was real: page content was painting outside the
paper's top edge. Comparing the pre-WebGL build against this one on the book and viewport it was
reported in — the editor route at 1470×840, DPR 2 — the strip above the paper held one row of page
content at worst channel 15 before and nothing after; three other configurations of the same book
ran 1 to 2 rows at 21, 48 and 54, all clean now. Paint order was the standing suspect and this path
replaces it, which fits.

Seeing it took a correct instrument and two wrong ones. Asking whether anything above the paper
differed from the desk reported a 26px band that was the book's own shadow. Then hiding `.fb-page`
to isolate the content took the paper's background with it, so the paper's antialiased top edge
read as content bleeding out. Only the content layers can be masked, and `npm run curl:live` now
asserts it at a threshold calibrated between the defect and a fainter residual that predates this
work and does not move.

**Three new checks, because the fallback is silent by design.** `create()` returning null looks
exactly like success from the outside, so a one-character shader mistake would turn the whole
renderer off with every other suite still passing. `npm run curl:probe` holds the colour
handover, `curl:mirror` holds the GLSL deformation against its TypeScript twin (61 points, and
five deliberate breakages to prove it catches them), and `curl:live` asserts the thing is
actually running in the real viewer.

**The book is a canvas, and the DOM page layer is gone.** One painter, every frame. `"in-flight"`
mode, the flap mirror, its pre-mirrored face, its gloss gradient and settle ramp, the `.is-folding`
and `.is-gl` classes, and the 2D fold's whole per-frame write — two clip paths, a transform, a
quantised drop-shadow filter — are all deleted. Selectable page text goes with them, deliberately;
see the accessibility note in the README. An accessible text view outside the canvas is a **tracked
follow-up, not part of this change** — the README says what it needs and where the marker to remove
is. Shipping this means shipping a viewer whose page content no screen reader can reach, which is a
promise worth making explicitly rather than by omission.

Not a feature. A removal, and the removal *is* the fix for a class of defect rather than a rewrite
that happens to avoid it. Every one of these existed because two renderers had to agree about one
frame: the flap slot lit for a renderer that was not drawing it, page content bleeding past a clip
the mesh does not need, a colour handover that had to be byte-identical, a fore-edge rim that broke
that identity, `opacity: 0.001` to stop four pages re-rastering at the commit, an overlay toggle
costing 25ms → 434ms, a blank spread from a texture warm racing a path that could paint without it.
With one painter none of them is expressible.

**It also exposed the bug it was reported alongside.** With the DOM page no longer covering for it,
a freshly loaded spread came up as blank cream with a gutter down the middle — textures resident,
faces resolved, frames drawn, all of them before the uploads finished. The canvas draws during
layout, the textures land later in the idle warm, and `preserveDrawingBuffer` means that early frame
is what stays on screen for ever, because nothing redraws a book at rest. Two fixes: a face with no
texture is now skipped rather than drawn as `--fb-paper`, and an upload repaints. Measured at rest,
pixel variance 64 where flat paper is under 3.

**The bundle fell**, which is the direction a removal should move it: 84.5kb raw to 81.7kb, and 24.9kb
brotli to 24.1kb — 28.3kb over the wire including the stylesheet.

**A turn that finished early was backed out, and the dead time it targeted reclassified.** The tail
of a turn's easing is real: on a 57-frame button turn the last frame with more than half a pixel of
crease movement lands at +799ms and the commit at +949ms, so about 150ms passes — 66ms after
thresholding — in which the geometry changes by less than a pixel. Ending the tween on measured
corner travel instead of the clock removed it, and was wrong three times over. It edited
`packages/fold/src/controller.ts`, which WEBGL_CURL.md §1 puts out of bounds precisely because every
gesture in `npm run accept` depends on its timing contract. It changed spring-back, unmeasured and
unintended: a peel covers about 4% of a turn, so every frame of its return is sub-pixel, and the
guard that was supposed to spare it was reasoned about rather than tested — the test written
alongside asserted only that the corner returned, not how long it took. And the mechanism never
closed: the commit itself was shown to be visually inert, edge stack 0.00px, face swap
content-identical, landed frame unchanged. If nothing visible happens at the commit, dead time
before it cannot be producing a visible landing.

So it is a **responsiveness cost, not a rendering defect** — the turn holds the reader 66ms longer
than it needs to, and nothing in that window looks wrong. It is not the thing behind "not smooth",
and a peel that snaps back in half its duration would have been a worse bug than the one being
fixed.

**`generateMipmap` is not the reason mipmaps measured worse, and now there is a number.** The
recorded explanation was that it averages sRGB-encoded bytes on an `SRGB8_ALPHA8` texture, losing two
thirds of a stop of midtone contrast per level. Measured directly by `scripts/curl-mipcheck.mjs` — a 2×2
black/white checker generated down, level 1 read back through a framebuffer attachment — ANGLE Metal
stores **188**, which is 50% linear light correctly re-encoded. The driver's arithmetic was right all
along.

`npm run curl:alias` now separates the two questions the old table asked at once. Against a lanczos
reference in linear light, a hand-built linear chain lands within 0.06–0.23 RMS of the driver's and
is slightly worse at two minifications; *both* chains score worse than no chain at all, by 0.5–1.2
RMS. That second gap is trilinear being blurrier than a correctly sized resample, and a static
fidelity metric punishing blur harder than it punishes the sparse errors of undersampling. Which
means the metric cannot answer whether mipmaps should be on: the defect they address is temporal,
and every frame it is measured on is still.

So the hand-built chain was backed out rather than shipped — 4.9kb raw, a Blob Worker and a third
more upload bytes is not a price worth paying to insure against a case measured absent. It is kept
whole in `patches/linear-mip-chain.patch`, and `npm run curl:mipcheck` is the thing that would say
the insurance is needed: one run, one number, 188 or 128. Together those cost nothing and lose
nothing.

**`npm run curl:motion` measures a turn while it is turning, on any flipbook in a browser.** Every
other instrument here scores the renderer against a synthetic reference or against its own past
self, which cannot answer "is this as steady as the thing we are trying to beat". This captures a
turn frame by frame with compositor timestamps, tracks the fold by the centre of mass of what
changed since the previous frame, and reports pacing, displacement, and a pair — sharpness (HF
energy in the moving sheet) and instability (what changes between frames that motion compensation
cannot account for). A pair rather than a score, because mipmaps trade one for the other and any
single number picks a side.

It was calibrated against the one knob available before being trusted, six captures a side with
`generateMipmap` switched on in the real viewer: sharpness 23.5 → 22.0, separated cleanly and in
every run; instability 0.25 → 0.22, right direction, but ±16% run to run so not separated at n=3.
The sharpness axis is usable now; the stability axis reports a direction and needs `--repeat` before
it can settle a close call. Two bugs were found and fixed on the way, both of which had it measuring
something other than what it claimed: tracking the fold by the *extent* of change since rest reports
a turn that travelled everything on frame one and then stalled, and a block search of ±6px against a
typical displacement of 20px measures how often matching failed rather than how much the texels
crawled.

**Measured against the reference product, on the same PDF.** Their reader and ours, same document, same viewport,
same capture, four turns a side, at comparable pacing — 471ms against 581ms, sweeping 112%/s against
99%/s:

```
                       ours    ours+mips   reference
sharpness              64.8      60.7       52.2
instability (matched)  0.449     0.325      0.151
```

**Our sheet is three times jitterier than theirs between frames, on the same pages at the same
speed.** That is the first number in this investigation that is both large and not explained away by
the instrument, and it is the one that says the reader's complaint is real. A driver mip chain
recovers about a third of it for 6% of sharpness, and leaves us still 2.15x out. They are not
blurring their way there either: at 52.2 sharpness they reach 0.151, where we at 60.7 reach only
0.325, so they sit on a better curve rather than at a different point on ours.

**The cause is not established, and two measurements argue against the obvious one.** First, the
2.52x minification the whole aliasing case was built on is a portrait book at DPR 1; measured in this
configuration the shoes catalogue draws a 1600px raster onto 1273 device pixels, **1.26x**, which is
barely undersampled and cannot support a 3x crawl. Second, the reference product is a 2D canvas renderer — no
WebGL, backing store exactly twice the CSS box — so their fold is a flat warp where ours is a
cylindrical mesh with per-fragment lighting and a swept shadow map. The instability measure models
each block as a pure translation, and a simpler deformation fits that model better *by construction*.
Some unknown share of 3x is us drawing a harder thing, not drawing it worse.

So the next measurement is ours against ourselves: turn off the shadow and flatten the lighting, and
see how much of the residual is shading rather than texels. Filtering stays closed until something
implicates it — mipmaps recovered a third of the gap by blurring, which is what blurring does, and
`curl:mipcheck` plus `patches/linear-mip-chain.patch` remain the whole of our position on it.

An earlier run of this against a *different* book on the reference product reported 1.20x and "no material
difference". That comparison was worthless and the same-document one replaced it: different content
drives sharpness hard, and their fashion catalogue turns at 20%/s against our 112%/s, so it was
scoring two renderers at wildly different speeds and calling the result filtering.

**The gesture and viewer layers, from the same audit.** Twenty-one defects, every one reproduced
before it was fixed and covered by a test afterwards. The ones a reader would actually meet:

- **A resize that changed the book from a spread to a single page stranded them.** `measure()`
  recomputed the viewport, and with it `spread` and `leafCount`, but only resolved the requested page
  on the very first pass — so 700px → 1400px at page 30 of a 40-page book produced `currentPage` 59,
  a leaf index past the end, no page elements mounted in either slot, and both `next()` and `prev()`
  refused. A blank book with no way out but the contents panel, from dragging a window across 980px.
  The held page is now carried through the flip, anchored on `currentPage` — the leftmost visible
  page, which is what the counter names and what a deep link carries.
- **Jumping while a page was still turning landed one page off.** `goTo` moved the leaf but left the
  tween running, so it painted the outgoing fold over the new spread and then committed onto the
  *new* leaf: `goTo(20)` mid-turn reported 19 and settled on 21. The controller had no way to cancel
  a tween — `cancelDrag()` only ever handled a drag — so `cancelTurn()` was added for it.
- **Resting the cursor near a page edge did four things it should not.** The 44px grab band arms a
  peel at any height, and a peel left `#turn` non-null, which every one of these read as a turn in
  progress: arrow keys and the Next button silently queued instead of turning and replayed later in a
  burst; every video and iframe on the spread was hidden while still playing, audible and invisible;
  the whole book slid sideways by about 14 design units at the cover and back on retract; and the
  speculative warm rescheduled itself every 400ms for ever without spending a retry, so it never ran.
- **A cancelled pointer sequence ate the reader's next click.** `pointercancel` was routed to
  `pointerUp`, so it committed a turn and set the click-suppression flag — and since no `click`
  follows a cancel, nothing ever cleared it. The next genuine press on a link or a toolbar button was
  swallowed.
- **A trackpad swipe followed by a corner grab drove the fold twice.** `pointerDown` cancelled the
  frame loop but left the wheel's settle timer armed; it woke up, read the drag's state as its own,
  and wrote alternate frames — a fold that shakes rather than moves, and one that could commit with
  the finger still down.
- **An interrupted turn dropped the page instead of handing it over.** A press mid-tween cancelled
  the frame and emitted null: the spread came back, `onCommit` never ran, and the half-turned page
  un-turned. It now takes the sheet over on the same pivot and follows the finger's movement rather
  than snapping to it.
- Also: a leaked `ImageBitmap` on the teardown path, `is-turning` stranded for the session on a lost
  context, single-page mode never warming the backward page, prefetch missing page 1 at the cover,
  `setResolution` inert whenever a `srcset` was present, and `destroy()` leaving the document
  `keydown` and window `hashchange` listeners attached so an arrow key still drove a torn-down book.

**Two test harnesses were not testing what they claimed, which is the finding worth keeping.** In
`controller.test.ts` the `cancelAnimationFrame` stub was a no-op, so a cancelled tween carried on
painting and no test could have caught a cancel that was never issued. In `mount.test.ts` the rAF
stub passed `Date.now()` where the code reads `performance.now()`, so every tween measured its
progress against the Unix epoch and clamped to 1 on its first frame — **no test in that file had ever
seen a turn in flight.** Both suites were green throughout. All the pre-existing cases still pass
against the corrected harnesses, which is the only reason to believe they were testing anything else.

Two reported symptoms were examined and left alone deliberately. A peel mounting the under-page and
the flap is a re-parent, not a build — both pages are already pooled — and a hovered corner is the
best notice of an imminent turn the book gets. And the face resolution still treats a peel as
folding, because the renderer draws a leaf whenever it is handed a turn, so excluding it would lay a
page of blank paper over the page being hovered.

One judgement to be aware of: the texture cache no longer stays frozen while a corner rests lifted,
which means an upload can land inside the 160ms peel-in tween. That is a possible dropped frame on a
hover, traded against a cache that was previously cold for as long as the cursor stayed there.

**An audit of the renderer, and what it turned up besides the black line.** Five parallel reviews —
the curl's rendering path, the gesture and viewer layers, code quality, measured performance, and a
read of the reference product. What follows is the renderer's half.

- **`webglcontextlost` asked for a context back that nothing wanted.** `preventDefault()` is the
  signal that an application *wants* restoration, and it is what makes the browser rebuild a context
  and fire `webglcontextrestored`. This renderer does the opposite by design — it marks itself dead
  and `book.ts` drops it — so the call was asking the driver to rebuild for an object already
  destroyed. Removed; the comment above it now describes what the code does.
- **`createShadowTargets` leaked on all four of its bail paths.** The second soft target failing
  stranded the depth texture, its framebuffer and the first soft pair. Only reachable on a driver
  already refusing allocations, which is when leaking three of each is least affordable.
- **`leaf.frag` never declared sampler precision.** GLSL ES 3.00 defaults fragment samplers to
  `lowp`, and a lookup returns its sampler's precision — so on a GPU that honours `lowp` the
  decoded-linear page would arrive at about 1/256, collapsing everything below linear 0.004 and
  blowing the very gate `curl-probe.mjs` exists to hold. Desktop drivers promote to fp32, which is
  why the probe never caught it. `blur.frag` had the line; this file did not.
- **`upload()` bound a texture without selecting a unit**, so it rebound whichever unit the last
  draw left active. Harmless only because every draw rebinds all three anyway — a coincidence, not a
  guarantee.
- **`aQuad` had no location assertion** where `aGrid` has one; a `-1` there makes
  `enableVertexAttribArray` a no-op and the shadow silently disappears.
- Dead weight removed: `TextureCache.exempt`/`has`/`frozen` and the `limit` option had no callers
  anywhere including tests; two ternaries in `#drawFlat` were constant after an early return;
  `#leafForward` was a local dressed as instance state and is now a parameter beside `leafX`, which
  was already one; the `CAMERA_Z` re-export duplicated `index.ts`'s star export.
- Comments that had stopped being true: `#drawFlat` promised a skipped page leaves the previous
  frame standing, when `draw()` clears the buffer 150 lines earlier and it leaves a hole; the
  renderer's header still described a flat `clip-path` fallback that no longer exists; `leaf.frag`
  and four test files still spoke of `always`/`in-flight` modes and falling back to the 2D fold; the
  shadow chain is five passes, not four. The measurements in all of them were kept — only the claims
  about a second renderer were wrong.

The colour probe still passes at worst-channel 2 of 255 and all ten visual baselines at 0.0000%.

**A black line down the middle of the book, on every flip, for a few milliseconds.** Reported from
the editor, alongside the observation that the progress bar only moved *after* the line appeared.
Those are the same event: the line was the last rendered frame of the turn, and the bar moves at the
commit that replaced it.

`Math.sin(Math.PI)` is 1.2246e-16, not zero, so `radius(1)` came out at **2.16e-9** on a 560-unit page
where §3.5 requires exactly zero. Geometrically that is nothing. But `leaf.frag`'s crease occlusion
gated on `uRadius > 0.0` and applied a flat 22% darkening with no radius term at all — so at `p = 1`,
where the crease sits exactly on the spine, a full-strength dark band switched on for one frame and
vanished at the commit. `sin(0)` being exactly 0 is the only reason the same thing did not happen at
the start of every turn.

Two fixes, because the comment above that code had been describing the intended behaviour rather than
the actual behaviour for some time. `radius` now returns the endpoints exactly instead of computing
them. And the occlusion now genuinely fades with the curl, as it always claimed to: the closing
frames ramp 10.3% → 6.6% → 3.6% → 2.3% → 0 instead of holding 22% and falling off a cliff.

The second half matters beyond the flash. A band two `uAoWidth` wide — 61 design units — was sweeping
the sheet at constant strength for the whole turn, moving about 27 units a frame, so roughly half its
area changed brightness every frame from occlusion alone: a per-frame instability with nothing to do
with the geometry moving.

**Measured, rather than assumed.** `npm run curl:motion` against the stored `reference-shoes` baseline,
before and after, same document and same pacing:

```
                  before   after
instability        0.449   0.329     -27%
sharpness           64.8    65.1     unchanged
vs reference       2.97x   2.18x
```

So about a quarter of the excess residual was this defect, bought back at no cost in sharpness. That
corrects the reading taken when the reference product's technique was first understood — the gap was
called "substantially the price of the curl", and a quarter of it was not the curl at all. What
remains at 2.18x still plausibly is: they rigidly rotate a static bitmap, and a measure built on
per-block translation flatters that by construction.

All ten visual baselines still match at 0.0000%; the worst channel at `p = 0.97` moves from 2 to 7,
which is the fade showing up exactly where it should and nowhere else.

**How the reference product actually draws a turn, and a scope note.** SPEC.md §8 says it is
studied for product and UX decisions only, with no use of their viewer code. That was set aside
deliberately and on the record for one question: what technique produces a turn three times steadier
than ours. Their bundles were read to understand the approach, not to copy it — nothing of theirs is
in this repo, and §8 still stands as written for anything else.

What it turns out to be: the flip is **turn.js 4.1.0** with modifications, and pages are rasterised
**from the vector PDF by PDF.js**. The raster is sized `getDesiredCanvasSize` → CSS page width ×
`devicePixelRatio` at the resting quality tier — exactly one device pixel per CSS pixel, no
supersampling, re-rendered on zoom through tiers up to 6× and on resize only when the rounded target
size actually changes. So a page is never resampled: it is re-rendered at the size it will be shown.

The fold itself is two effects. Covers get `hard` — a flat two-panel `rotateY` with
`preserve-3d`/`backface-visibility`. **Every interior page gets `sheet`, which is not 3D at all**: a
2D `rotate` plus `translate`, the classic rigid flat-paper fold with the crease on the perpendicular
bisector, clipped by nested `overflow:hidden` wrappers with counter-rotations. No mesh, no curvature,
no subdivision anywhere. What sells the curve is paint: three gradients recomputed every frame — a
flap gradient running transparent → black → **white at the crease** (that terminal white stop is the
specular sheen that reads as a rolled edge), a cast-shadow band 1.2× further out, and a `box-shadow`
peaking mid-turn.

It is driven by per-frame JS at rAF cadence, not by a CSS transition — `cubic-bezier` appears zero
times — easing `easeOutCirc` composed with a Bézier smoothstep, over a 1000ms turn against our 700ms.
Their drag path is not rAF-coalesced: `_fold` runs synchronously on every pointermove.

That is a different machine from ours in the way that matters here. We deform a 64×64 mesh and light
it per fragment every frame; they rigidly rotate a static bitmap and paint gradients over it. A
motion-compensated residual is close to zero for a rigid 2D transform of unchanging pixels almost by
construction — which is most of the 3x, and it is the price of the curl rather than a defect in it.

Two things fall out of that. The measured stability gap is not evidence for any filtering change:
they resample nothing and still come out *less* sharp than us, 49.1 against 64.8. And their turn
reads as curved without any curved geometry, which is a standing reminder that the effect is mostly
in the shading — worth knowing before spending anything more on the mesh.

**Three mechanisms in a row were reasoned about and then found absent when measured** — the two
guards above and the sRGB claim. Each was plausible, each had a fix built for it, and each fix was
either inert or a regression. The rule that follows: measure the mechanism before building the fix,
not after. `curl:mipcheck` costs one command and would have saved the chain being written at all.

**A fresh database could not be created, and every existing one hid it.** `ALTER TABLE
sessions ADD COLUMN IF NOT EXISTS rotated_at` was written up with the other `ADD COLUMN`
statements, two hundred lines before `CREATE TABLE sessions`. On any database that already
had a sessions table it did nothing, which is every machine anybody ran it on; on an empty
one it raised `relation "sessions" does not exist` and took the whole of `ensureSchema` down
with it. So `npm run db:migrate` — step one of a first deploy — worked everywhere except on
the new database it exists for. `IF NOT EXISTS` makes a statement safe to repeat; it does not
make it safe to run out of order, and only running the baseline against nothing proves it.
There is a test that does exactly that now.

**A password can now be a lock with R2, via `R2_PRIVATE`.** A protected book already rewrote
every asset URL to a cookie-checking proxy, but that gate is only reached when the app is
serving storage — with a public bucket, R2 answers first on its own hostname, where no cookie
exists. The new mode keeps the bytes in the bucket and stops it serving them: assets address
this app, which checks the password before reading the object. The cost is a hop per asset and
the egress R2 gives away free, so it is a setting rather than the default; a catalogue nobody
locks stays on the fast path. Adjacent fixes the mode made necessary: `/assets/*` sends
`private` for a protected book instead of relying on `Vary: Cookie`, which CDNs may ignore,
and both asset routes now share one content-type map — the short copy knew three extensions,
so an overlay's video was served as `application/octet-stream` and played nowhere.

**Half-configured storage stops the boot.** Four R2 credentials set out of five used to fall
through to the filesystem in silence, which is the worst available outcome: the worker writes
rendered pages to a container's local disk, the web app looks for them in a bucket, every book
404s its own pages, and nothing anywhere says "storage is misconfigured". It now refuses to
start and names the variable that is missing.

**The download control withdraws the file rather than hiding a button.** `controls.download`
hid the toolbar button while the manifest went on publishing `pdfUrl` next to it — and for an
open book the manifest is public, so "downloads off" meant the source PDF was one JSON fetch
away. The URL is now absent unless the control is on, in the renderer, the re-theme endpoint
and on duplication. The default is off, because anyone can upload here without an account and
the original file is the one that can carry a payload; `DEFAULT_DOWNLOAD=true` restores it.
What this does *not* close, and DEPLOY.md now says so: the source is stored at
`books/<slug>/source.pdf`, a key derived from the public slug, so a public bucket serves it to
anyone with a share link no matter what the control says.

**The unlock rate limit counts in Postgres.** In memory it was per process, so eight attempts a
minute became eight per instance — the ceiling loosened exactly when a deploy grew enough to
need it. Still keyed per client, so one guesser cannot lock out a book's real readers; the
password box and the email form now count under separate scopes, having previously shared a
bucket where eight lead submissions jammed the password. It fails open if the count cannot be
read: a degraded database should not become a total outage of the books the brake protects, and
scrypt's ~50ms an attempt — which is what actually bounds a determined attacker — is unaffected.

**`npm run preflight` and `npm run smoke`, plus `Dockerfile.web` and a compose stack.** The
first reads the environment and nothing else, so it can be pointed at a host's variables before
anything is deployed to them; it fails on what will serve something wrong and warns about what
is merely a choice. The second makes ten requests against a running production build — the
health probe's verdict on the database and the bucket, the security headers, and the inversion
where `/embed/*` inherits `frame-ancestors 'none'` and every embed on the internet stops
rendering. It refuses a dev server, whose headers are not the ones being deployed. The
container files exist so that "any host" includes the ones that only take an image, and so
`docker compose up --build` brings web, worker, Postgres and a one-shot migrate service up
together.

**A page whose image had not arrived was not drawn at all, so turning onto it showed blank
paper.** Reported as a white space left behind when flipping. The chain is three deliberate
decisions meeting: `pages.ts` puts the manifest's LQIP on the page div rather than on the img,
precisely so the img fading in from `opacity: 0` cannot take its own placeholder down with it;
`styles.css` then hides that div under `.is-canvas`, and its comment already noted that this
"is what takes its LQIP background out"; and `#drawFlat` refuses to draw a page it has no
texture for, on the sound argument that drawing flat paper would state confidently that a page
is empty. Each is right on its own. Together they leave the canvas — now the only painter —
with nothing to put in the hole, and `draw()` has already cleared the buffer, so the reader
gets `--fb-paper` until the upload lands.

Measured rather than inferred, because the first three guesses were all wrong. The ten fold
baselines passed bit-for-bit throughout, since they hold a *loaded* book at exact progress; the
DOM reported the page as `is-loaded` in every frame sampled after a 2.5-second settle; and the
LQIP data URI turned out to be a valid 20x28 WebP that painted correctly in a control div
dropped into the same document. What finally named it was asking the renderer: `incomplete:
true`, with the two pages on screen absent from `resident`, their computed background reading
rgb(251,250,247) — the paper colour exactly.

The fix is the placeholder the manifest has always carried, uploaded as a stand-in texture and
keyed by its own URI so `stale()` still reports the real page as owed and replaces it the moment
it decodes. A page in flight is now drawn as itself out of focus. It is refused mid-turn like any
other upload, which is the right side to err on — a `texImage2D` on the opening frame is the
stall the whole warm exists to avoid.

`npm run curl:live` grew the check, and it is calibrated against both populations rather than
tuned until it passed: with images throttled below what can arrive inside the check, the spread
measures **0.0** pixel variance without the stand-in — flat paper, to the limit of the
instrument — and **57.5** with it, against a threshold of 20 and a resting page at 62.6. The
viewer's own suite cannot cover this: happy-dom has no WebGL2, so the curl path is unreachable
from it, which is why that file says the real-Chrome harnesses are where it lives.

**And the same blank spread by a second route: a jump warmed nothing.** `#scheduleWarm` is
reachable from a commit and from the mount — the note on the latter records it having been
"only reachable from `onCommit`" until a freshly loaded book was caught drawing its first turn
on flat paper. Arriving at a spread by jumping is the third way in, and it was missed in
exactly the same way: `goTo` painted, prefetched the images and announced the change, and
nothing ever uploaded them. Measured on a throttled jump to page 52, `incomplete: true` with
`resident` still naming the spread that had been left, indefinitely — so the page rail, a
contents entry, a search hit and a `#page=` link all landed on blank paper and stayed there
until something else happened to schedule a warm. One line, and the same measurement after it:
`incomplete: false`, with the destination and its neighbours resident.

**A cover opens onto the desk, and the desk now takes its shadow.** Reported as a white mark
beside the book while the cover is in flight. Measured off the report's own screenshot rather
than guessed at: the patch reads 226–255 with R=G=B, where the paper is 251,250,247 and warm —
so it was never a page and never the white slab `book.ts` already records killing. It is the
stage, exposed because a cover spread genuinely has one side only.

What made it read as paper is that it is *brighter* than paper. The stage carries a radial
highlight and `.fb-sheet` a warm glow, so the patch a lifting cover exposes is the brightest
part of the desk — 254 against the paper's 251 — which is the opposite of what a lifted board
does to a table.

So the renderer draws the one thing that is really there: `uDeskOnly` paints the leaf's cast
shadow onto the bare half and nothing else, black at the shadow's own strength, premultiplied
and transparent everywhere the shadow does not fall. Only while a sheet is in flight and only
when the shadow passes ran, so a settled cover is the frame the baselines hold, to the pixel.
Across the exposed half the reading goes from a flat 249 to a graded 95–223 under the sheet.

For the record, since the question came up: the reference product never exposes a half at all.
Its book is only as wide as the sheet that is turning — the cover rotates as a two-panel board
over whatever the background happens to be, usually a photograph — so nothing it draws can be
mistaken for a page. Studied per SPEC.md §8, for the product decision only. The remaining gap
here is not geometry but the glow: damping the sheet's halo on a light stage would finish the
job, and it would change the resting look, so it is a baseline re-bless and a separate call.

**The desk is no longer brighter than the paper.** The last step of the white-mark report, and
the cause turned out not to be the one proposed. The sheet's warm halo and the stage's pool of
light were both suspected; switching each off and re-reading the same pixels moved the stage
beside the book by five levels and by zero. What was really there is plainer: "None" painted
`#ffffff`, the paper is `#fbfaf7`, and a stage brighter than the pages lying on it is a
relationship no desk has ever had. It passes unnoticed until something exposes bare stage the
size of a page — which opening or closing a cover does, every time.

`PLAIN_STAGE` is now `#f4f2ed`: seven levels under the paper, carrying its warmth, so "None"
still reads as a white room rather than a grey one. Beside the book the stage goes from 255 to
242–244 against paper's 251, and the page is the lightest thing in the frame again.

**The ten headless baselines were re-recorded, deliberately.** They *passed* unchanged — an
11-to-18 level shift sits inside the 24-level channel tolerance, which exists for raster noise
and measured 17 on saturated colour when it was calibrated. A real change hiding under a
tolerance is how a baseline quietly stops meaning anything, so they record the stage that ships
rather than the one before it. The windowed set is untouched and therefore stale; it needs
`npm run visual -- --update` on a real machine, which is the only place windowed numbers are
worth taking.

**A turn nobody is holding now moves the way the reference product's does: most of the way at
once, then drifting down to rest.** The reader put the difference as "snowfall" against our
"iceball", and the reference's own code says why. Every animation in its flip engine eases with
`√(1 − (t − 1)²)`, and a turn runs the corner along a Bézier whose control points sit on its
endpoints — `smoothstep` of that eased value. Recorded frame by frame inside their page, through
their own animation helper (eased value within 0.004 of `easeOutCirc` on every frame): a 1000ms
turn, half the travel by ~130ms, 95% by ~490ms, and the last ~350ms spent floating the final per
cent — a light sheet pushed hard and caught by the air. Ours took 160ms of a 640ms turn to reach
halfway and was still covering 0.4% of the turn per frame in its final frames, so it met the page
with momentum, which is what makes paper read as heavy. Keys, buttons and clicks now run that
curve (`drift` in `controller.ts`), and so does every gesture that turns the page — see the
release, below.

**The default turn is 1000ms, as theirs is.** Their flipbook viewer sets `duration: 1e3` for every
book. The 640 it replaces came from a screencast that measured their turn at 623ms — which is
where a 1000ms drift turn stops moving by more than a pixel a frame, 99% of the way there, so the
capture timed the visible part and called it the whole. A 640ms turn therefore ended exactly where
theirs begins to float.

**Letting go finishes the turn the way the reference does, and a hovered corner rises the way
theirs does.** A released drag, a flick and a trackpad swipe that turn the page now run the same
`drift` as a keyed turn, for a full turn, from wherever the corner was let go; one that does not
turn runs `easeOutCirc` home over 0.8 of a turn — the reference's 800ms against its 1000. The hover
peel lifts over 500ms and drops over 800ms on `easeOutCirc`, where it popped in 160 and 220 on a
cubic. All three read out of the reference's code: one easing helper animates everything there.

This reverses a principle, on the reader's request (2026-12-02) and with the trade named: the
release used to open at the hand's speed, so the fold picked up the reader's velocity, and
`fold:continuity` asserted that seam. The reference launches a slow let-go instead, and the launch
is half of what reads as snowfall. Position is still continuous at the release (jumps ≤ 0.6px against
a 4px limit); velocity is not — 3.1 to 6.9 px/ms across the release scenarios, and a hard flick now
*slows* at the release, 8.0 to 2.0 px/ms, exactly as the reference's does. The harness reports that
seam in its own `Δv rel` column instead of asserting it, and holds every other handoff as before:
the worst of them is now 0.08 px/ms, and a landing hands to rest at 0.01.

A settle now ends once less than a quarter of a design pixel of its travel is left (`LANDED_PX`).
`drift` lands flat to fourth order, so run to the clock a 900ms turn spent ~110ms moving the corner
by hundredths of a pixel while the page counter, the hash and any queued turn waited on the commit.
Cut there, the last visible frame is within 0.55px of home and `fold:continuity` reports no stall in
any scenario — it showed 32ms on the button turns the day before. Removed with the old release:
`EASE_OUT_POWER`, the cubic Hermite and the velocity solver, which nothing calls any more.

The curve it replaces, `EASE_OUT_POWER = 2.45`, was fitted to the same product from a screencast,
and the screencast is why it was wrong: the opening rush lands in frames a capture drops under
load, and the drift is a fraction of a pixel per frame, under its change threshold. It saw the
middle of the curve and fitted one with neither end. `fold:continuity` stays 13/13; the button
scenarios show an opening Δv of 1.70 px/ms inside the turn against the 1.8 limit, which is the
rush. (They briefly showed a 32ms "stall" too — the final frames moving under 0.05 design px — and
`LANDED_PX`, below, removed it.)

**The page after the one you landed on no longer costs a frame to prepare.** `decodeForUpload`
claimed to decode pages off the main thread and did not: `createImageBitmap` on an `<img>`
decodes synchronously in Chrome, 14–23ms per 1600×2071 page with the promise already settled
when the call returns. The warm asks for several pages a pass, so the idle callback after every
landing ran 41–59ms — once 275ms — and a reader turning again inside it got a stutter the
reference product does not have (0 long frames in 15 turns on the same machine). The decode now
starts from a `Blob` of the same bytes, which returns in ~0ms and decodes elsewhere; the fetch is
answered from the HTTP cache (22 of 22 at `transferSize` 0), and anything that cannot be fetched
falls back to the element as before. Alternated A/B on one server, 36 keyed turns a side:
post-landing long frames 12 → 0, turns with a frame over 20ms 14 → 2.

**A hovered corner no longer flickers as it lifts and as it drops.** `easeOutCirc` is a square
root, `√(1 − (k − 1)²)`, and is not a number for k < 0 — which the first frame of a tween
regularly is. A browser stamps every callback with the frame's start and handles input inside the
frame before running them, so a tween begun from a pointermove (always, since Chrome aligns those
to the frame) or from a key press or release that lands between the vsync and the frame starting
sees its first frame arrive a millisecond or two *before* its own `t0`. The power curve this
replaced went fractionally negative there and nobody could see it; this one handed the renderer a
NaN corner, which draws no sheet at all for that frame. Measured on the production build by
reading back the progress the renderer drew on every frame: every hover, in and out, 10 of 10;
one keyed turn in eight; some released drags. Progress is now clamped to [0, 1] at its source
(`elapsed` in the controller), so a frame from before the start draws the start. After: 0
undrawable frames in 10 hovers and 10 keyed turns.

The same per-frame record answers the wider "jittery" question, and the answer is not timing: the
frame-to-frame regularity of the drawn progress is ours 0.003–0.009 (median relative deviation
of a step from its neighbours) against the reference product's 0.03–0.06 on its own book, ten
times steadier. Texture sampling was ruled out too: at the reader's 1.41x minification, drawn a
frame at a time against a DPR-4 supersampled render of the same geometry, the frame-to-frame
change in sampling error is under one grey level in 255, and a mip chain does not reduce it
(0.84 → 0.81) while costing 13% of the page's sharpness. Still open: the first fold after a load —
hover or turn, whichever comes first — loses 1–4 frames to GPU work in the viewer
(`IOSurfaceImageBacking::WaitForCommandsToBeScheduled`, 74–106ms on the GPU main thread). Not
the shader disk cache (a warm profile still shows it), not a texture upload (none in that
window), and not the renderer on its own (the curl probe's first curl, with bitmaps or images,
is 17ms).

**Turning back to back no longer shows blurred pages.** Reported with screenshots: mid-turn, the
sheet's back and the page it uncovers drawn as soft smears, "like it loads on every turn". Those
are the 20×26 LQIP placeholders, uploaded for a page with nothing better resident, and the
reader was seeing them for whole turns. Everything that put the next pages on the GPU — prefetch,
building the pool's page elements, the upload — ran in an idle callback after a commit, and the
upload began only once the pool had built and loaded that page's `<img>`. A reader pressing again
once the page looks still starts the next turn at the previous one's commit (the 1000ms turn
looks settled at ~600ms), so there was never an idle callback, the pages were never built, and
nothing re-attempted a face whose image arrived mid-turn. Counted on the production build by
tagging each texture with the size it was uploaded at and checking every draw: at a press every
700ms, 46–60 of a turn's 60 frames drew a placeholder; at 1000ms and slower, none. Three changes:
`decodeForUpload` takes a URL, so a page is decoded from its bytes without its element; a turn
also decodes the pages past its destination (off the main thread, so it costs the fold nothing);
and a decoded page the freeze turns away is held (`#ready`, at most four) and uploaded on the next
pass, which for back-to-back turns is the next turn's first frame, where it is a face and exempt.
After: 0 placeholder frames and 0 missing faces over 8 back-to-back turns at 500, 600, 700 and
1000ms, and over 4 drags. The first back-to-back turn can drop one frame where those uploads land.

**No trace of a page beside the covers as they turn.** Reported with a screenshot: closing onto
the back page, a pale page-shaped slab with the book's drop shadow round it stayed beside the
board as it swung away, and the same on the left when turning back to the front cover. Three
causes, one picture. The sheet that carries the book's paper, halo and drop shadow is sized once
per turn, and on a closing turn it is a full spread because the leaf starts out lying there — so
it went on outlining the page after the page had gone (measured: the vacated half read 251 against
129 in the shadow under it). The structure key that decides when to re-size it said "something is
folded" without saying whether it was a hover peel or a turn, and every mouse drag starts as a peel
handed straight to the drag in the same direction — so a drag kept the peel's at-rest layout (still
solo, no `data-retract`, full-width sheet). And past the back page the layout's arithmetic lands on
`pageCount`, not -1, so the renderer was handed a page that does not exist for the half the last
leaf leaves and drew nothing there, not even the desk with the leaf's shadow on it (at rest on the
back page it also reported every frame `incomplete`). Now: the key distinguishes peel from turn;
faces that are not pages are -1; and on a half with no page under the leaf the sheet's edge follows
`leafCover` per frame — an inner bound on what the leaf covers (`w·cos πp` for a board, the
crease's nearest approach to the spine for a soft leaf) — so the shadow retreats with a closing
leaf and grows under an opening board instead of arriving at the commit. Held at three points of
each turn: the sheet's edge at 21.6% → 38.4% → 50% of the frame, both ends, with no slab. No frame
cost on a turn onto the back cover.

**A hovered corner is a dog-ear, and only a corner offers one.** Reported as "flickering when I
hover the trackpad on the book, like a flash, and for a second it shows part of a page".
Photographed held beside the reference product: theirs folds back a small dog-ear at the very
corner, about 5% of the page across; ours rolled up a bright, glossy strip down nearly the whole
outer edge. The peel moved its corner along the turn's arc — 58px across and 9px up — so its crease
stood almost vertical and curled the full height of the page; and the hover used the press's hit
zone, which includes a band down the entire outer edge, so a cursor anywhere along the side set it
off and moving along it switched corners. Now the peel moves the corner the same distance across
and in (`peelPoint`, shared with the press that picks it up, so a grab still does not jump), at
`PEEL_PROGRESS` 0.025 — legs of 5% of the page — and hover is offered by the corners alone; the edge
band still grabs on a press. Separately, resting fingers on a trackpad drift, and any
horizontal-dominant wheel event drove the fold: 15px of drift lifted a sliver of the next page for
most of a second, and over a lifted corner it dropped the peel in one frame (0.045 → 0.003) first.
A gesture now has to travel `WHEEL_DEADZONE` (20px) sideways before it folds anything; past it,
the whole of its travel counts, as before, since a deliberate swipe opens with 40–220px in its
first event.

The dead zone also removed a twitch after every trackpad turn, found through the acceptance suite
rather than by looking for it. Replayed on the previous build: a flick commits, and 50ms later the
momentum tail — a few pixels still arriving after the fingers lift — lifts the *next* page to
p = 0.010 and lets it fall back over 770ms. That spring-back was the only thing the suite's DPR 1
flick and riffle cases had ever timed (their deltas arrive at full size there and carry the page
over under the fingers, leaving no settle tween), so removing it left them reporting "no turn was
measured" with every page correct. `accept.mjs` now treats a wheel turn finished under the fingers
as a turn with nothing to time, still held to every page check, and says so on its line.

**No stutter at the start of a turn after reading a spread.** The first fold after a load lost
1–4 frames around its third frame, and finding out why showed it was never about the first fold:
it is idle time. Every turn after a few seconds on a spread stalled — 4 of 4 at 12s apart, 3 of 3
at 7s, 2 of 3 at 4s, 1 of 3 at 2.5s — and earlier probes had missed it by turning every 1.7s. The
GPU thread sat 74–113ms in `SwapBuffers → ScheduleOverlays → WaitForCommandsToBeScheduled`: the
canvas is a display overlay at DPR 2, so the compositor waits for the curl's GPU work, and the first
curled frames after a rest cost about 100ms of it. Bisected: the renderer alone reproduces it after
10s idle (3 of 3), so not the viewer; CSS kill-switches on filters, DOM slots and the book's shadow
left it untouched, hiding the canvas removed it; unrelated heavy drawing beforehand did not help
(3 of 3), so not the GPU's clock; running the shadow passes offscreen did not help (3 of 3);
switching the cast shadow off nearly did (1 of 3, 33ms); one curled frame did (0 of 3), and lasts at
least 1.5s but not 3. `CurlRenderer.warm(faces)` draws that frame and puts the resting frame back in
the same task — the canvas reads back byte-identical — and `CurlWarmth` runs it 150ms after reader
input (never in the input's own task, which is often the one starting a turn) and every 1.2s for 20s
after, then stops, so a book left open does not keep a GPU awake. A/B on one server, a reader's
pattern — the pointer drifting over the page for 8s, then a key — four turns a run, two runs a side:
turn-start stalls 8 of 8 (50–283ms) without, 0 of 8 with. The acceptance suite cannot show this — it
turns every 2s, too soon for anything to go cold — and its A/B was within its noise (22 against 29
dropped frames over 36 cases). The first turn after a long absence with no input still pays once.
Seen along the way and not addressed: occasional 50–240ms main-thread tasks mid-turn, in both arms.

**No line down the middle of the book as a page lands.** Reported with a screenshot: "when we flip
a page this line appears for a second in the middle then disappears, like the page finally landed,
and the progress bar moves along with it". It was the turn's own last frames failing to converge on
the resting frame the commit swaps in. Read off the canvas 800ms into a keyed turn (p = 0.998), at
the spine: a band 3–4 device px wide at 153 where the landed page is 222; the landing leaf at 241
with no gutter valley where the resting page has its 221–227; and the page beside the spine 18
levels darker under a contact shadow. The commit at ~900ms removed all three in one frame, and the
progress bar moved in the same frame because both follow the commit. The drift curve made it
visible: the old turn passed through that stretch in a frame or two; this one spends ~300ms there
looking landed. Three causes. A barrel whose half-circumference is shorter than one grid cell has no
vertex on it, so one triangle spans it from flat to flipped and its interpolated normal swings
through the horizontal — a wall lit edge-on; the leaf shader now fades its shading to flat paper as
πR falls from two cells to one (`resolved`), which is where the mesh stops being able to draw the
barrel anyway. The cast shadow fades with the same test (`barrelResolved`, unit-tested), since a
curl two pixels high threw a hard contact shadow. And the leaf now carries the gutter valley — the
resting page's where it still lies, the landed page's as it arrives (`uLeafGutter`) — which also
removes a 20-level step beside the spine on a turn's first frame. Held in the curl probe against the
resting frame on each side (`.perf/spineline.mjs`): p = 0.002, 0.998 and 0.9995 now within 4 levels
(were 20, −69 and −69); on the viewer's canvas at 800ms within 1 level, still fading at 700ms. The
curl from p = 0.012 to 0.988 is untouched, and so is a hovered corner. The headless visual baselines
were re-recorded for it: the leaf's valley moved three mid-turn shots by up to 20 levels, inside the
tolerance, which is exactly where an intended change must not be left to hide.

**The progress rail sets off with the turn.** It moved with the commit, about 900ms into a turn and
~300ms after the page had visibly landed — "the progress bar moves along with it after a few ms".
The controller now says where a turn is heading the moment that is decided (`onHeading`): at once
for a key, a button or a click, at the release for a hand, which can still take the page back; a
spring-back says it is going home, and a hovered corner says nothing. The book turns that into the
destination spread's first page and the viewer moves the rail there, its own 420ms ease carrying
it alongside the page. The counter, the address and the thumbnails still name the spread on screen
until the commit replaces it. On the production build: rail 33% → 43% within 50ms of the key while
the counter still read "pp. 08–09"; a drag let fall back left it where it was.

**The page under a backward fold no longer flashes up.** Found in a screen recording on the back
cover: with the trackpad over the book, the cover was replaced by the page beneath it (XY-33) for
50–250ms at a time, three times in nine seconds. `crease()` handles a drag too short to have a
direction (under `MIN_DRAG`, 2 design px) by giving the normal a fixed direction — `+x`, always.
That is right for a forward turn, whose home corner is on the page's right edge, and exactly
backwards for a backward one: with the home corner at x = 0 the whole of the page landed on the
side that lifts, so the sheet was drawn folded over and out of view. Every backward fold passes
through it — the first frame of a backward drag, swipe or hovered corner, and the tail of every
spring-back, where the corner creeps the last 1.5px home (measured: the last 4 frames, ~70ms,
of a small backward trackpad swipe on the back cover showed the page beneath). The longer, softer
spring-back made that tail long enough to see. The fallback now points out through the edge the
home corner is on. After: 0 such frames in three repeats of that swipe, and in 416 frames of a
hovered back-cover corner lifting and dropping.

### Known limitations

- **Mobile touch, iOS Safari and VoiceOver are untested.** A different engine, a different
  gesture model, and real hardware. On the backlog, not claimed.
- **Reduced motion is not respected by the non-fold page effects** (slide, cards, coverflow);
  only the fold's controller consults the query.
- **The GitHub Actions workflow has never run.** There is no remote. Its fragile parts were
  checked locally — the slug extraction against real ingest output, and a shell variable that
  needed exporting because `GITHUB_ENV` only reaches later steps — but Actions itself has not
  executed it.
- **The 60-page fixture is synthetic.** It scales page count without scaling decode or raster
  cost, so it says nothing about a long document full of photographs.
- **`clip-path` repaints where a transform would composite.** No measured problem at present;
  the ceiling is unchanged.
