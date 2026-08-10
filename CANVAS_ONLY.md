# Directive — one paint path, canvas only

## The decision

Selectable text is no longer a requirement. The product target is Heyzine: the book is a
canvas, and nothing else. Drop the DOM page layer entirely.

`"always"` mode becomes the only mode. Delete `"in-flight"`.

This is not a new feature. `"always"` already exists and already passes 13/13 in curl:live.
The work is removal.

## Why this is the unlock

Nearly every defect of the last four days came from two renderers having to agree on one
frame, not from the curl:

| Defect | Existed because |
|---|---|
| Flap slot leaving a white page | DOM flap mirrored the GL leaf |
| 11px band | DOM paint order vs GL paint order |
| §7 / §11 pixel identity | A resting page had to be byte-identical across two renderers |
| §4 rim inversion | The rim broke that identity |
| §6.2 `opacity: 0.001` | Dimming a DOM layer without forcing a re-raster |
| Overlay toggle 25ms → 434ms | Compositing a DOM layer above the canvas |
| Blank cream spread on load | Texture warm racing a DOM path that could paint without it |

None of these can occur when there is one renderer. Do not fix them individually. Remove the
condition that produces them.

## What goes

- `"in-flight"` mode and every branch on `mode`
- The flap mirror, `#fillMirror`, `#flapMirror`, `.is-folding`, `.is-gl`
- `.fb-page__img`, `.fb-page__text`, `.fb-page__links` as painted DOM
- `#paintFold`, `#paintEdges`, and the 2D fold renderer
- The §7 colour-handover gate and the §11 no-flash requirement — both compare two renderers
  that will no longer both exist. The probe stays useful as a *texture upload* correctness
  check; say so, and stop calling it a handover gate.
- The a11y text-layer cases. Replace with an honest statement of what the canvas does and
  does not provide.
- The 10 visual baselines, which are baselines of the deleted renderer. Regenerate against
  the canvas.

## What has to be true afterwards

1. **Every visible page comes from a texture.** No `--fb-paper` background standing in for a
   page that has not loaded. If a texture is not resident, draw the previous frame or a
   deliberate loading state — never blank paper. Both attached screenshots are this bug:
   `#page=16` is a blank spread, `#page=18` has content on the left and blank paper on the
   right. Under one path this is a single code path with a single answer.
2. **Textures are resident before a page can be reached.** The bounded twelve-pass retry
   stays. Add: never present a spread whose textures are absent — block on them, with the
   previous spread held on screen.
3. **The canvas owns the full book area**, including the gutter, the edge stack and the
   shadow. Nothing paints above it except UI chrome.

   > **Amended — this was three things with three answers.**
   >
   > **The gutter: done.** In the shader, reproducing `.fb-page::after`'s three stops, composited
   > toward the tint rather than multiplied toward black. See `light.ts`.
   >
   > **The desk shadow under the book: stays in the DOM, permanently.** Not unmet — declined, on
   > purpose. It is static decoration on `.fb-sheet`, below the canvas, and it never has to agree
   > with the canvas about a frame. Moving it into the shader buys nothing a reader can see and
   > costs a baseline regeneration. "Nothing paints above it" already holds: the shadow paints
   > below.
   >
   > **The edge stack: moved, and only as a shadow receiver.** This is the part that matters, and
   > the reason is the curl's own shadow. The shadow map lives in the canvas, so a DOM stack
   > cannot receive anything — mid-turn the lifted leaf hangs above a stack that does not react to
   > it, and that specific failure reads as pages curling rather than as a book opening.
   >
   > Measured before committing to it, fixture at 1360×900, turn held at p = 0.500 with the shadow
   > live, mean luminance per column across the paper's right edge:
   >
   > ```
   > paper →  159 160 160 160 161 | 230 230 225 222 226 203 228  ← stack
   > ```
   >
   > A 70-level step at the boundary, on a stack 47 device pixels wide. The shadow stops dead at
   > the paper's edge with plenty of stack for it to have fallen on.
   >
   > Scope: the stack as geometry in the depth pass, the leaf's shadow landing on it, and the stack
   > occluded by the lifting page. Not a re-render of the book's furniture — the stack's own look
   > (the 1px line pitch, the clip that reveals how many leaves remain) is solved and cheap where
   > it is.
   >
   > The diagnostic is worth keeping for anyone repeating it: if the stack is too narrow at the
   > viewport under test for anything to land on, the honest answer is to amend this requirement
   > rather than to build it. At 0.412 scale on a 20-page book the stack is 23 device pixels, which
   > is the marginal end.
4. **Zoom is texture resolution**, not a DOM re-layout.

## §8 — `create()` returning null changes meaning

Right now a refused context is survivable: the 2D fold is still present, so the book degrades
to a flat fold and the `console.warn` is a note about the machine. Once the DOM path is
deleted, there is nothing behind it. `null` means no book.

So decide this before step 2, not after:

- **Keep a deliberate fallback**, or **fail visibly**. A blank canvas with a warning in the
  console is neither. If there is no fallback, the viewer must render a stated message —
  the reader is told their browser cannot display the book, rather than being shown nothing.
- The `console.error` of the driver's compile log stays as-is. That part of §8 is correct and
  is now the only diagnostic that exists.
- The stub-context test stays and gains a case: context refused, with the user-visible result
  asserted, not just the console output.

My recommendation is fail visibly rather than keeping the 2D fold alive purely as a fallback —
retaining it reintroduces the two-renderer condition this whole change exists to remove. But
it is a product call about how much of the audience loses the book, so it needs the WebGL
support numbers for the real traffic before it is settled.

## What stays

- `packages/curl/` unchanged — the mesh, the wrap, the shading, the shadow map. That work is
  correct and it is the part that matters.
- The πR clamp. With `controller.ts` still authoritative, the clamp remains the right answer.
  Re-binding becomes cheaper to consider later, since the controller no longer coordinates
  with a second renderer, but it is not part of this change.
- The compile-log failure path from §8.

## Accessibility — decide deliberately, not by deletion

Removing the text layer removes screen-reader access to page content. That is a real loss and
it should be a stated product decision, not a side effect. Heyzine's answer is a separate
accessible text view rather than a live DOM layer under the canvas. Recommend the same: keep
the extracted text, expose it outside the canvas, and record the decision in the README.

## Sequence

1. Force `"always"`, delete the mode branch, and see what breaks. Do not repair the DOM path.
2. Delete the DOM page layer and the 2D fold.
3. Close the blank-texture case in the two attached screenshots.
4. Regenerate baselines against the canvas.
5. Rewrite the suite against what now exists — not the old suite with cases commented out.

Bundle should fall, not rise. Report brotli.
