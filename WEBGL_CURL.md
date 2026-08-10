# WebGL page curl — implementation instructions

Task: replace the 2D reflection fold with a real 3D cylindrical curl — mesh deformation,
per-fragment lighting, projected shadow, show-through — matching what a WebGL flipbook
renderer does.

Written against this repo at the commit where `packages/fold/src/geometry.ts` folds by
reflection and `packages/viewer/src/book.ts#paintFold` writes `clip-path` + `matrix()` per
frame. Read those two functions before starting; everything below is relative to them.

Work in the phase order in §9. Do not start by writing shaders.

---

## 0. Status — implemented

All eight phases shipped. `packages/curl` is the renderer; `book.ts` drives it; the flat fold in
`packages/fold/src/geometry.ts` remains as the no-WebGL2 fallback and is still tested.

Where the checks live, since §10 predates them:

```
npm run curl:probe    §7's colour handover — worst channel and clustered pixels, no server needed
npm run curl:mirror    the GLSL deformation against wrap.ts, 58 points across 5 folds
npm run curl:shots     held-progress stills; --serve to drag a corner by hand
npm run curl:live      the renderer is actually running in the real viewer, both modes
```

Four sections were amended against what was learned building them, each marked **Amended** in
place: §3.3a's binding consequence, §4's fore-edge rim, §6.2's dimming, and §10's bundle budget.
The counts in §1, §10 and §11 were written when `accept` had 23 cases and `visual` had nine
baselines; both have grown, and the numbers are corrected where they appear.

---

## 1. What changes and what does not

**Does not change. Do not touch these files.**

- `packages/fold/src/controller.ts` — the gesture layer. It consumes pointer coordinates and
  emits `TurnState { dir, cornerY, px, py, p, dragging, peel }`. That contract is exactly
  what the new renderer needs, unchanged. Every gesture — drag, flick, wheel, keyboard,
  queued riffle, peel, spring-back — keeps working with no edit. Every case in
  `npm run accept` must still pass without modification. (23 when this was written; 52 now.)
- `packages/fold/src/pagination.ts`.
- `packages/fold/src/geometry.ts` — **keep it and keep it exported.** Two reasons: it is the
  R→0 limit of the new deformation (§3.4), which gives us a free correctness test; and it is
  the no-WebGL2 fallback (§8).

**Changes.**

- New package `packages/curl` — the WebGL2 renderer. Owns nothing but "given a `TurnState`,
  two page textures and a page size, draw the book."
- `packages/viewer/src/book.ts` — `#paintFold` delegates to the renderer instead of writing
  clip paths, transforms, gloss gradients and drop-shadow filters. `#build` creates the
  canvas. `#warm` uploads textures.
- `packages/viewer/src/styles.css` — the `.fb-flap__*` rules and the `.fb-slot--flap`
  `opacity: 0.001` hack become dead under the WebGL path. Leave them in place for the
  fallback; do not delete.

---

## 2. Package layout

```
packages/curl/
  package.json          name "@flipbook/curl", same shape as packages/fold
  tsconfig.json
  src/index.ts          public surface: CurlRenderer, CurlOptions
  src/renderer.ts       context, programs, FBOs, per-frame draw
  src/mesh.ts           grid vertices + index buffer, built once
  src/wrap.ts           the deformation, as pure TS — CPU mirror of the vertex shader
  src/textures.ts       upload, eviction, DPR, colour space
  src/shaders/leaf.vert.ts
  src/shaders/leaf.frag.ts
  src/shaders/shadow.vert.ts
  src/shaders/shadow.frag.ts
  src/shaders/blur.frag.ts
  src/wrap.test.ts
```

Shaders as exported template strings in `.ts` files, not `.glsl` — `packages/viewer/build.mjs`
is esbuild with only a `.css` loader, and the viewer must stay one self-contained IIFE
bundle (SPEC.md §3). Do not add a loader.

`wrap.ts` existing separately from the vertex shader is deliberate and not duplication for
its own sake: it is what the property tests assert against and what `#hitTest` uses. Keep the
two in lockstep and say so in a comment at the top of each.

---

## 3. The deformation

### 3.1 Page space

`x ∈ [0, w]`, `y ∈ [0, h]` in the same design units `book.ts` already uses (`#size`, derived
from `medianAspect`). `z = 0` is flat, `+z` toward the viewer.

### 3.2 The crease is unchanged

Reuse the crease from `geometry.ts` exactly — do not re-derive it:

```
n = normalize(O - P)                  // O = origin corner, P = pointer
d = midpoint(O, P) · n
f(X) = X·n - d                        // f > 0 is the flap side
```

`t = (n.y, -n.x, 0)` is the crease direction (the cylinder axis).

Also keep using `bind()` from `geometry.ts` to pull an impossible fold back to the nearest
possible one before deforming. A page that detaches from its binding looks broken in 3D for
exactly the same reason it does in 2D.

### 3.3 Wrap around the cylinder

For each mesh vertex `X`, let `s = f(X)` and `R = radius(p)` (§3.5). Let `C = X - n·s` (the
vertex projected onto the crease line).

```
s <= 0                 flat base
                       pos = X                          z = 0        N = +ẑ

0 < s < πR             on the barrel, θ = s / R
                       pos = C + n·(R·sin θ)             z = R·(1 - cos θ)
                       N   = ẑ·cos θ - n·sin θ

s >= πR                past the half-turn, flat and inverted
                       pos = X - n·(2s - πR)             z = 2R
                       N   = -ẑ
```

Sanity checks that must hold, as tests:

- `θ = 0` → `N = +ẑ`, a flat page facing the reader.
- `θ = π/2` → `N = -n`, an upright page showing its face back toward the spine.
- `θ = π` → `N = -ẑ`, fully turned, facing away.
- When `πR` exceeds the flap's depth the whole flap is barrel and there is no inverted flat
  region. That is correct — it is what a small peel looks like. Do not clamp it away.

### 3.3a Crease compensation — required, added after phase 1

The wrap above, applied to the crease as `geometry.ts` derives it, does **not** land the
corner under the pointer. Past the barrel the corner sits at `P + n·πR` — short of the
finger along `n`, by a quarter of the page at peak radius.

That is an artifact, not paper. Real inextensible paper pinched at a corner holds that
corner *at the fingertip*; the crease moves to satisfy it. The bisector construction is only
correct at `R = 0`, and `geometry.ts`'s own header states the principle it breaks: "O lands
exactly on P. That is what folding real paper does."

Shift the crease offset before wrapping:

```
d' = d - π·R/2
```

That moves the corner by `-n·πR`, landing it exactly on `P` at every radius. It changes
*which* crease, not the deformation — arc-length conservation is untouched, and at `R = 0`
the shift is zero, so §3.4 and both seamless commits survive unchanged.

**Do not pre-compensate the pointer instead.** `n = normalize(O - P)`, so moving `P` rotates
the crease as well as sliding it, and the controller derives `p` from corner x via
`progressFrom`. A fictional pointer puts the controller and the renderer into disagreement
about where the corner is — the desync that "one tween serves every input" exists to prevent.
The controller's coordinate stays the truth; the renderer adjusts `d`.

Three consequences, each of which needs handling:

- **`bind()` must run against the compensated crease.** It moves toward the spine by `πR/2`,
  so folds that passed `creaseOk` against the raw crease may now cross the binding. Untested,
  this looks like a page detaching from its spine.

  > **Amended.** The concern is real and worse than it sounds — measured across 9087 bound drags,
  > the unclamped shift crosses the binding on **75.8%** of them, by up to 74.8 design units. That
  > is not an edge case, and the reason is structural: `bind()` returns the *furthest* fold that
  > keeps the sheet on its spine, so a hard-dragged corner arrives with `d` already sitting exactly
  > on the constraint, where any negative shift breaks it.
  >
  > But re-binding against the compensated crease is not available. `bind()` would need `R`, `R`
  > needs `p`, and `p` derives from the bound pointer — and it is called from `controller.ts`,
  > which §1 forbids touching and which this very section says must stay the truth. The renderer
  > cannot ask the controller to know about the renderer.
  >
  > So the shift is **clamped to the room the binding has** — `compensate()` in `wrap.ts`, covered
  > by a property test over every drag a reader can make. What that costs, measured: every gesture
  > that synthesises its corner (buttons, keys, flicks, riffles, the visual suite) lands the corner
  > exactly on the pointer, lag 0.00u. Free-hand drags improve from a median 122.5u to 79.8u, and
  > the worst case is unchanged. Where it clamps, the residual is physically right: a bound sheet
  > already at its limit has no spare length, and curling consumes more of it than lying flat, so
  > the corner genuinely cannot reach.
  >
  > Full compensation everywhere is still possible and means opening §1 to teach `bind()` about the
  > curl. Worth doing as its own change, with its own accept run, rather than inside this one.
- **The base extent is now a function of `R`.** If the DOM draws the base half in
  `"in-flight"` mode, its clip has to move every frame. Simpler and preferred: once a turn is
  live, WebGL draws both halves, and the DOM owns only the resting frame.
- **`R_MAX` needs re-tuning at phase 4, not before.** `0.085 * w` was chosen blind. With
  `πR/2` of extra committed material the fold reads considerably curlier than the flat one.
  Judge it on screen.

  > **Judged, and left at `0.085`.** The premise does not hold: that material is spent on *reach*,
  > not on curvature. Uncompensated the corner fell `πR` short and the flap covered visibly less of
  > the page than the 2D fold; compensated, the two silhouettes land on each other — same extent,
  > same angle, same corner. Compared at p = 0.5 against the flat fold's own baseline, 0.085, 0.070
  > and 0.055 differ only in how tight the leading-edge roll is, and none of them moves the sheet.
  >
  > The visible difference between the two renderers at this radius turned out not to be curliness
  > at all: the flat fold's flap is washed pale by its 86%-white gloss gradient, and the curl's is
  > the page's own colour, lit.

### 3.4 The R → 0 identity — the test that protects the whole thing

At `R = 0` the third branch reduces to `pos = X - n·2s`, `z = 0`, which is
`X - 2(n·X - d)n` — the reflection matrix in `geometry.ts` line for line.

Write this as a property test in `wrap.test.ts`: for random corners, pointers and page sizes,
`wrap(X, crease, R = 0)` must equal `foldGeom(...).reflection` applied to `X`, within 1e-9.
This is the single most valuable test in the new package. It proves the new geometry is a
strict generalisation of the geometry that already ships, and it is what makes the DOM
handoff in §6 provably seamless.

Replace the old `geometry.test.ts` invariant `flap area + base area = page area` — a cylinder
has arc length greater than its chord, so area is no longer conserved. The invariant that
does survive: **arc length along `n` is conserved.** Integrating along the deformed surface
from the crease to the flap's far edge must equal the flat distance, for every `R`. Property-
test that instead.

### 3.5 Radius as a function of progress

```
R(p) = R_MAX * pow(sin(PI * p), 0.65)
R_MAX = 0.085 * w        // tuning constant, top of renderer.ts
```

**Hard requirement: `R(0) = 0` and `R(1) = 0`.** Both ends of the turn must land at the flat
reflection geometry, because that is what makes the start and the commit seamless. Any
alternative curve is fine as long as it satisfies this. Do not use a constant R.

### 3.6 Projection

Do **not** build a general camera. Apply the CSS-equivalent perspective divide about the
book's centre, with the same distance the existing coverflow mode uses:

```
CAMERA_Z = 1800                       // design units, matches perspective: 1800px
scale  = CAMERA_Z / (CAMERA_Z - z)
screen = centre + (pos - centre) * scale
```

Named `CAMERA_Z`, not `D`, deliberately: `d` is already the crease offset from §3.2 and the
two appear within a few lines of each other in the vertex shader. Do not reintroduce a
single-letter name here.

Why this and not a projection matrix: at `z = 0` the scale is exactly `1`, so **a resting
page is pixel-identical to the DOM page it replaces.** That property is the whole reason §6
is cheap. A general perspective matrix does not give it to you for free.

### 3.7 Mesh

`mesh.ts`: a regular grid over the page, `MESH_COLS = 64`, `MESH_ROWS = 64`, triangle-strip
with degenerate joins or an element index buffer — either is fine. Built once at construction
and never rebuilt; only uniforms change per frame.

64×64 is chosen so the crease can fall anywhere at any angle without visible faceting. If
profiling says it is too many, reduce rows before cols — the crease is more often nearer
vertical than horizontal — and re-check faceting on a diagonal drag from a bottom corner,
which is the worst case.

---

## 4. Shading

All lighting in linear space. See §7 on colour, and treat it as load-bearing.

```
LIGHT_DIR       = normalize(-0.35, -0.55, 0.76)   // upper-left, front
AMBIENT         = 0.34
SPEC_POWER      = 24.0                            // paper is matte with a slight sheen
SPEC_INTENSITY  = 0.16
AO_WIDTH        = 0.055 * w                       // crease occlusion falloff
SHOWTHROUGH_MAX = 0.14
```

**Two-sided.** The leaf shows page *k* on one face and page *k+1* on the other. Flip the
normal by `gl_FrontFacing` and select the texture by the same test. Getting this backwards
shows up as the reverse page reading correctly but lit from the wrong side, which is subtle
and easy to ship — check it deliberately.

**Diffuse.** `max(dot(N, L), 0.0)`, plus `AMBIENT`. This alone replaces the static
`linear-gradient` in `book.ts:1169`. Delete that gradient and `#glossAngle` under the WebGL
path; the highlight now moves because the surface moves, which is the point.

**Specular.** Blinn-Phong, `SPEC_POWER` / `SPEC_INTENSITY` above. Keep it restrained. An
over-bright specular reads as plastic, and paper is not plastic — this is the single easiest
way to make the result look worse than what it replaces.

**Crease ambient occlusion.** Darken by proximity to the crease on *both* sides, falloff
`AO_WIDTH`, max around 0.22. This is what makes the fold read as a physical crease rather
than a bend in a lit sheet.

**Gutter shading.** The existing `.fb-page::after` gradient (18% at the spine, out to
transparent at 15%) is the resting-state gutter. Under full-canvas mode it must be
reproduced in the shader with the same numbers, and it must apply to the under-page too —
read the long comment above that rule in `styles.css` before changing anything about it. It
documents a real bug where a dark band appeared at the commit.

**Show-through.** Mix in the opposite face's texture, weighted by
`SHOWTHROUGH_MAX * clamp(-dot(N, L), 0, 1) * curvature`, so a leaf ghosts its reverse only
when it is genuinely between the reader and the light. Sample the opposite face at the
mirrored UV. Overdone, this looks like a bug; keep the ceiling low.

**Fore-edge rim.** A 1–2px darkened rim along the leaf's free edges, width scaling with
`1 - abs(dot(N, V))`, so the sheet in flight has thickness. The resting stack keeps using
`.fb-edges` — do not try to render the stack in WebGL, it is a solved and cheap DOM element.

Also skip the *bound* edge. A leaf has no free edge at the spine, and darkening it draws a
line down the middle of the book.

> **Amended.** This section originally asked for `abs(dot(N, V))`, and that is wrong three ways
> over. It is widest where the surface faces the reader, so a page lying flat gets the full 2px
> border all the way round — which breaks the pixel identity §7 and §11 both require of a resting
> page, at both ends of every turn, on the page that has just landed. It is also backwards
> physically: a sheet's thickness is visible when you catch it edge-on, not face-on. Inverted, a
> flat page gets no rim (`dot` is ±1, so the term is 0) and the barrel's upright band gets the
> most, which is where paper actually shows its edge. The inversion is the only form that
> satisfies the rim, the pixel identity and the physics at once.

---

## 5. Projected shadow

The leaf casts onto the page beneath it. This is the effect that most separates a real curl
from a flat one, and a `drop-shadow` filter cannot do it — the current
`drop-shadow(±lift ...)` in `book.ts` is a silhouette halo capped at about 20px.

Shadow map, one directional light:

- `SHADOW_MAP_SIZE = 1024`, depth texture, rendered from `LIGHT_DIR`.
- Pass 1: the deformed leaf only, depth only, `shadow.vert.ts` / `shadow.frag.ts`.
- Pass 2: the main pass samples it for the flat pages, 3×3 PCF, plus a small slope-scaled
  bias. Shadow strength ~0.45 max.
- `blur.frag.ts`: one separable Gaussian over the shadow term, radius scaling with the
  leaf's height above the page — contact-hardening. Cheap and it is most of what sells it.

Respect `manifest.theme.pageShadow === false` by skipping both passes entirely — see the
comment in `#paintFold` about why that gate lives in the renderer and not the stylesheet.

---

## 6. Integration into `book.ts`

### 6.1 The canvas

In `#build`, create `<canvas class="fb-book__gl">` inside `#inner`, above the slots
(`z-index: 4`), `pointer-events: none`. Backing store at `min(devicePixelRatio, 2)`, resized
in the existing `#remeasure` pass — never per frame.

### 6.2 Mode flag

```ts
type CurlMode = "in-flight" | "always";
```

Add it to `BookOptions`, threaded from the manifest theme.

**`"in-flight"` — recommended default.** At rest the DOM page renders, exactly as today. On
the first frame of a turn, dim the pages in motion (`opacity: 0.001`, not `display` and not
`visibility`), show the canvas, run the curl. At the commit, hide the canvas and restore. The
curl itself is identical to `"always"`; the only difference is who draws a *flat* page, and
by §3.6 a flat page is pixel-identical either way. You keep the text layer, `fb-page__links`,
full-text search and everything `scripts/a11y.mjs` asserts, and nobody selects text mid-turn.

**`"always"` — full canvas.** The canvas owns every frame; the DOM page images, text layer
and link layer are never shown. Visually the same as `"in-flight"`. What it costs:
`.fb-page__text` selection and copy, screen-reader access to page content, `fb-link` hover
targets, in-page browser find, the `zoom.ts` PDF.js vector path, and `npm run a11y`. If you
implement this mode, say so in the README's decisions section — the current text there
("Pages are real DOM, not canvas… That is the whole point of the project") becomes wrong and
must be rewritten rather than left to contradict the code.

Implement both. Default `"in-flight"`.

> **Amended.** This section originally asked for `visibility: hidden` on the pages in motion.
> Chrome does not raster what it considers invisible and `visibility: hidden` qualifies, so all
> four pages would need re-rastering at the commit as the DOM took the spread back — the same
> failure the long note above `.fb-slot--flap` in `styles.css` records as a 573ms frame, moved
> from the start of a turn to the end of one. `opacity: 0.001` is this repo's own measured
> workaround for exactly that, and using it here is consistency rather than deviation. A
> thousandth of an alpha underneath an opaque canvas cannot be seen, and it keeps every page
> rastered and ready to be handed back.
>
> Under `"always"` the pages are never shown at all, so there is nothing to keep warm and
> `visibility: hidden` is correct there — with the exception of overlays, which stay live DOM
> above the canvas and are hidden only while a sheet is moving. See §6.6.

### 6.3 `#paintFold`

```
if (mode === "fold" && renderer)   renderer.draw(turn)
else                               existing clip-path path   // fallback, §8
```

Under the WebGL path, `#paintFold` stops writing: `slots.right/left.style.clipPath`,
`#flapMirror.style.{clipPath,transform}`, `#flapGloss.style.*`, `#slots.flap.style.filter`,
`#glossAngle`, `#flapLift`. `#applyCentre` and `#paintEdges` still run every frame — the
centring offset and the migrating page stack are DOM and stay DOM.

`GLOSS_FADE` and the settle ramp are no longer needed: the gloss was a fixed gradient that
had to be faded out before the commit or it tinted the landed page. Lighting derived from the
surface converges to the flat-page shading on its own as `R → 0`. Delete the ramp; do not
port it.

### 6.4 Which page is on which face

`#syncStructure` already resolves the page indices per slot and already knows which half is
the spine (`data-side`). Extend it to hand the renderer four indices — base-left, base-right,
leaf-front, leaf-back — plus the spine side. Keep the `role:index` pool keying; the note
about single-page mode resolving the under-page and the flap to the same page applies to
textures too.

### 6.5 Texture upload — read this before writing it

**Upload at rest, never on the first frame of a turn.** This repo has already paid for this
lesson twice: the `opacity: 0.001` rule in `styles.css` exists because Chrome skipped
rastering a fully transparent flap and uploaded its texture on the first frame of every turn
— measured at a 573ms frame. A `texImage2D` of a 1600px page is the same mistake with a
bigger constant.

- Upload in `#warm`, alongside the existing neighbour prefetch, off the critical path.
- Textures keyed by page index, LRU eviction at 8 entries. The built-page pool evicts at 24;
  textures are far more expensive, so the cap is lower.
- `page.images.screen` is already decoded into an `<img>` by `pages.ts`. Upload from that
  element — do not re-fetch.
- Never upload while `#turn !== null`. If a turn starts with a texture missing, draw that
  face with flat `--fb-paper` for that turn and upload after the commit. A one-turn
  degradation is invisible; a stall is not.
- Reuse texture objects on eviction rather than deleting and recreating.

### 6.6 Zoom and overlays

`zoom.ts` swaps to `page.images.zoom` or a PDF.js canvas, and the fold is suppressed while
magnified (a magnified drag pans). Under `"in-flight"` nothing changes. Under `"always"`, the
renderer must accept a higher-res texture on zoom and the vector path is simply gone.

Overlays (`fb-ov--*`: video, audio, iframe, image hotspots) are live DOM and cannot be
textured. Under `"always"` they must be hidden for the duration of a turn and restored at the
commit — an iframe cannot be sampled, and detaching one mid-turn reloads it. Under
`"in-flight"` they are hidden anyway with the rest of the page.

---

## 7. Colour — treat this as a correctness requirement

The commit hand-off has to be pixel-identical or it flashes. `book.ts` already documents a
uniform ~4 grey-level shift at the commit being visible enough to report as "the page stops
rather than lands", and `scripts/visual.mjs` uses a channel tolerance of 24 tuned to WebP's
YUV floor. A WebGL path that is a few levels off will read as a flash at every single turn.

- Page textures: internal format `SRGB8_ALPHA8`, so sampling decodes to linear.
- All lighting in linear.
- Encode linear → sRGB explicitly at the end of the fragment shader. Do not rely on the
  default framebuffer doing it.
- No `premultipliedAlpha` surprises: create the context with
  `{ alpha: true, premultipliedAlpha: true, antialias: true, depth: true }` and composite
  accordingly.
- **Verify, don't assume.** Draw a page at `p = 0` through WebGL, screenshot it, screenshot
  the DOM page at the same size, diff. Do this before building any lighting. If this diff is
  not clean, nothing downstream can be judged.
- **The clustered-pixel rule alone is not a sufficient gate here.** It is built to catch a
  moved edge and deliberately discards unconnected differences, so a *uniform* few-level
  shift across the whole page passes it. That is exactly the defect this section exists to
  prevent — measured: dropping the sRGB encode fails loudly at 59.9% clustered, but the
  gamma-2.2 shortcut, off by 8 levels, passes clean. **Gate additionally on worst single
  channel ≤ 3.** A correct 8-bit sRGB round trip cannot exceed ~2; every wrong transfer
  function measured lands at 8 or more. Record the measurements next to the threshold so it
  is never loosened blind.

---

## 8. Fallback

No WebGL2, context creation failure, or context lost: fall back to the existing
`foldGeom` + `clip-path` renderer, which is why §1 says keep it. `CurlRenderer.create()`
returns `null` rather than throwing; `book.ts` keeps both paths and picks one at
construction. Handle `webglcontextlost` by switching to the fallback for the rest of the
session, not by trying to restore mid-turn.

**A silent fallback is a hazard, not just a nicety.** A shader that fails to compile ships as
"the curl quietly does not exist for some readers and nobody finds out" — and shaders are
template strings with no compiler behind them, so a stray backtick in a comment truncates the
source and produces exactly that. Three rules: keep the fallback silent for the reader,
always `console.error` the compile log, and make `npm run curl:probe` **fail hard** if the
fallback is taken. Guard the template strings in `shaders.test.ts`, and assert there that the
renderer and the shaders agree on uniform names — a renamed uniform is a legal no-op that
draws an empty canvas.

`prefers-reduced-motion` is already handled in the controller (`REDUCED_MS`) and needs no
renderer change — a 1ms turn draws one or two frames and lands.

---

## 9. Phase order

Each phase ends somewhere you can look at the result. Do not merge phases.

1. **`wrap.ts` + tests, no rendering.** The deformation, the R→0 identity against
   `foldGeom`, the arc-length invariant. Pure TS, fast to iterate.
2. **Flat quad through WebGL2.** No deformation, no lighting. Prove §7's pixel-identical
   diff against the DOM page. Use `packages/viewer/preview.html` — do not run the whole app.
3. **Deformation, unlit.** Mesh + vertex shader + perspective divide, flat texture colours.
   Drag a corner. The silhouette should already look right; if it does not, phase 1 is wrong.
   Judge §3.3a here: the corner must sit under the pointer at every radius.
4. **Lighting.** Diffuse, then ambient, then AO, then specular, in that order, judging each.
   Show-through and the fore-edge rim last.
5. **Shadow.** Depth pass, PCF, contact-hardening blur.
6. **`book.ts` integration, `"in-flight"`.** Texture warming, structure sync, the commit
   handoff.
7. **`"always"` mode.** Gutter shading in-shader, overlay suppression, zoom textures, README
   rewrite.
8. **Test infrastructure**, §10.

---

## 10. Test and tooling impact — do not leave this to the end of phase 8 to discover

- **`npm run visual` — all ten baselines break, and the mechanism does too.** It aims at a
  progress, then *reads it back off the reflection the renderer wrote* and corrects. A mesh
  writes no matrix to read. Expose `renderer.debugState()` returning the `p` last drawn plus
  the crease `{n, d}`, and rewrite the readback against that. The rule that a shot which
  cannot be landed within 0.01 of its target fails rather than quietly recording different
  geometry must survive — it is the reason the suite is trustworthy. Regenerate with
  `--update` only after phase 5, and eyeball all ten.
- **`geometry.test.ts`** — replace the area-partition property test per §3.4.
- **`npm run accept`** — should pass untouched. If it does not, you changed the controller,
  which §1 says not to. The frame-time gate should *improve*: `clip-path` repaints where a
  transform composites (the standing open item in the README), and one composited canvas
  removes that ceiling. Measure a production build in `.next-prod`, never `npm run local` —
  the README documents two separate investigations lost to that trap.
- **`npm run a11y`** — passes under `"in-flight"`, fails under `"always"` by design. Make the
  suite skip with an explicit note in that mode rather than fail silently.
- **Bundle size.** SPEC.md §3 budgets the viewer at ~50kb. The renderer plus shaders will add
  roughly 12–18kb minified. Report the real number from `build.mjs`'s existing output line
  and update SPEC.md rather than quietly blowing the budget.

  > **Amended — the comparison this asks for is invalid.** `build.mjs` prints raw minified bytes and
  > SPEC.md quoted raw minified bytes, so following this instruction reports the curl as blowing a
  > 50kb ceiling by 68%. Nobody downloads raw bytes. Measured: the whole viewer is **24.9kb brotli
  > including the curl**, half the old figure, of which the renderer is 7.5kb — 8.4% of an 89kb
  > first load, against two page images that are five times its size.
  >
  > The `~50kb` was one parenthetical in an architecture diagram with no metric behind it and
  > nothing enforcing it. SPEC.md now quotes transfer size so the comparison cannot be made wrongly
  > again. 16.1kb *was* worth recovering and was: GLSL comments live inside template strings, so the
  > minifier cannot reach them, and `strip-glsl.mjs` removes them on the way into the bundle.
  >
  > If a real budget is wanted it should be set against a load metric and enforced by something that
  > fails.
- **The faint 11px band above the paper**, README's last open item — unresolved, and every
  DOM-level cause was eliminated leaving paint order as the remaining suspect. The WebGL path
  replaces that paint path entirely. Re-check it after phase 6 and close or re-file the note.

  > **Closed.** Page content was painting above the paper's top edge, and it is gone. On the book
  > and viewport it was reported in — the editor route, 1470×840, DPR 2 — one device-pixel row at
  > worst channel 15 before, nothing after; three other configurations of the same book ran 1 to 2
  > rows at 21, 48 and 54, all clean now. `npm run curl:live` asserts it.
  >
  > Getting a straight answer needed the right instrument and it was not the obvious one. "Does
  > anything above the paper differ from the desk" reports a 26px band that is the book's own
  > shadow. "Hide `.fb-page` and difference" takes the paper's background with it, so the paper's
  > antialiased top edge reads as content bleeding out. Only `.fb-page__img`, `.fb-page__text` and
  > `.fb-page__links` may be masked.
  >
  > Two things do not match the original report and are recorded rather than smoothed over: the
  > extent measured is 1–2 *device* rows against "about 11px", and it is even across the width
  > against "left side only". The 11px may be the shadow the bleed sits inside, or need a real
  > window rather than CDP emulation.

---

## 11. Acceptance

- A dragged corner shows a visibly curved leaf with a highlight that travels across the curl
  as the geometry moves, not a gradient that rotates with it.
- A soft shadow sweeps across the page beneath, hardening near contact.
- At `p = 0` and `p = 1` the rendered frame is pixel-identical to the DOM page under
  `scripts/visual.mjs`'s clustered-pixel rule. No flash at any commit, forward or back.
- All `npm run accept` gestures pass at DPR 1 and 2, warm and cold, on a quiet machine,
  against a production build. Median inside one refresh interval, nothing over 50ms.
- Every visual baseline regenerated and inspected, both runs of an unchanged build at
  0.0000%.
- No WebGL2 → the old fold, working, silently.
- `"in-flight"` mode: `npm run a11y` unchanged, text still selectable at rest, links live.
