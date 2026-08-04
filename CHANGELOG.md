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
