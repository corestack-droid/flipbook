/**
 * Frame-time readout for the fold.
 *
 * Smoothness complaints are unactionable without numbers — "laggy" can mean dropped
 * frames, a slow tween, or input latency, and the fixes are different. Enable with
 * `?debug=perf` on any book URL.
 *
 * Costs nothing when off: the overlay is never constructed and `sample()` returns
 * immediately.
 *
 * Three separations run through this file, each of which existed because mixing the two
 * sides produced a number that pointed at the wrong thing.
 *
 * **Tween frames from dragged frames.** A tween drives itself: it asks for a frame every
 * vsync, so a gap between two of them is the renderer missing a deadline. A drag does not
 * — the fold renders when the pointer moves, so every pause of a hand becomes a gap.
 * Mixed together they reported "117ms worst, 9 dropped" for a fold that never missed
 * anything; the hand had hesitated.
 *
 * **The handoff frame from the tween it starts.** Releasing a drag hands the fold from
 * the pointer to the tween, and the gap across that boundary is neither side's frame
 * time. Counted as the tween's first frame it made every released drag look like it
 * dropped one.
 *
 * **One turn from the next.** Long-frame attribution arrives asynchronously, a task or
 * more after the frame it describes, so an entry for the turn just finished can land
 * while the next is already being measured. Attributed to whichever turn happened to be
 * open, it blames the wrong one — and the entry that matters most is the one at the end
 * of a turn, which is precisely the one most likely to arrive late. Every turn therefore
 * carries an id and a window, and entries are matched to windows rather than to whatever
 * is current.
 */

const BUDGET_MS = 16.7;
/** Beyond this a gap between *pointer* frames is a pause, not a frame. */
const GESTURE_MS = 500;
/** Long-frame records kept. Only the current and previous turn are ever consulted. */
const SLOW_KEPT = 40;

/** A main-thread frame long enough for the browser to report it. */
interface SlowFrame {
  start: number;
  end: number;
  total: number;
  task: number;
  callbacks: number;
  layout: number;
  culprit: string;
}

interface TurnRecord {
  id: number;
  /** First frame of the turn, and the last one before the fold was handed back. */
  start: number;
  end: number;
  /** The gap across the pointer-to-tween handoff, when a drag was released. */
  handoff: number | null;
  /** The tween's own opening frame, kept apart because it pays for anything not warmed. */
  first: number | null;
  steady: number[];
  drag: number[];
  dropped: number;
  worst: number;
  /** The window of the worst gap, so a long frame can be matched to it. */
  worstFrom: number;
  worstTo: number;
  /** Time spent in the commit itself: landing, mounting, and everything after. */
  commit: number | null;
}

export class PerfMonitor {
  readonly enabled: boolean;
  #node: HTMLElement | null = null;
  #turns = 0;
  /** The turn being measured. */
  #open: TurnRecord | null = null;
  /** The turn on screen — kept so a late long-frame entry can still be attributed. */
  #shown: TurnRecord | null = null;
  #slow: SlowFrame[] = [];
  #last = 0;
  #wasDragging = false;
  #commitAt = 0;
  /**
   * Held so `destroy` can disconnect it.
   *
   * A PerformanceObserver is owned by the entry stream rather than by whoever constructed
   * it, so an undisconnected one is not garbage — it keeps this monitor, the container it
   * was given and every retained `SlowFrame` reachable for the life of the document, and it
   * goes on logging turns of a book that no longer exists.
   */
  #observer: PerformanceObserver | null = null;

  constructor(root: HTMLElement) {
    this.enabled =
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).get("debug") === "perf";
    if (!this.enabled) return;

    this.#node = document.createElement("div");
    this.#node.className = "fb-perf";
    this.#node.textContent = "drag a corner…";
    root.append(this.#node);

    this.#watchLongFrames();
  }

  /**
   * Attribute a slow frame to script, to style and layout, or to neither.
   *
   * A frame count says a frame was late; it cannot say why, and the difference decides
   * what to do. This has already cost real time: a stall reproducing on one machine and
   * not another showed zero long tasks and nothing in a CPU profile, because the work was
   * not JavaScript at all — a timeline trace found image decode at 23ms a page and raster
   * behind it. Neither of those instruments is something a person can be asked to run.
   *
   * `long-animation-frame` is, because the page observes it itself. Its three spans tile
   * the frame — tasks before rendering, callbacks such as rAF, then style and layout — so
   * a long *main-thread* frame comes back fully accounted for.
   *
   * Which makes its silence the more useful half. LoAF ends at presentation-ready and
   * knows nothing about raster, image decode or GPU upload, so a frame lost to those
   * produces no entry at all. A dropped frame with no entry overlapping it is therefore a
   * positive result rather than missing data, and `#render` says so in those words.
   *
   * Not `buffered`. Buffered delivery hands over entries from before the observer existed
   * — page load, first paint, the PDF worker starting — and every one of them would be
   * matched against a turn window it has nothing to do with.
   */
  #watchLongFrames(): void {
    if (typeof PerformanceObserver === "undefined") return;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerformanceEntry & {
            renderStart?: number;
            styleAndLayoutStart?: number;
            scripts?: Array<{ name?: string; duration?: number; sourceURL?: string }>;
          };
          const start = entry.startTime;
          const total = entry.duration;
          const render = entry.renderStart ?? 0;
          const styleAndLayout = entry.styleAndLayoutStart ?? 0;
          const worst = (entry.scripts ?? [])
            .slice()
            .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))[0];

          const slow: SlowFrame = {
            start,
            end: start + total,
            total,
            task: render > 0 ? render - start : total,
            callbacks: render > 0 && styleAndLayout > 0 ? styleAndLayout - render : 0,
            layout: styleAndLayout > 0 ? start + total - styleAndLayout : 0,
            culprit: (worst?.sourceURL ?? worst?.name ?? "").split("/").pop() ?? "",
          };
          this.#slow.push(slow);
          if (this.#slow.length > SLOW_KEPT) this.#slow.shift();

          const turn = this.#turnFor(slow);
          console.info(
            `[flipbook] turn ${turn ?? "?"} · main thread ${total.toFixed(0)}ms — ` +
              `task ${slow.task.toFixed(0)} · callbacks ${slow.callbacks.toFixed(0)} · ` +
              `style+layout ${slow.layout.toFixed(0)}${slow.culprit ? ` ← ${slow.culprit}` : ""}`,
            entry,
          );
          // Arrived after its turn was already drawn: redraw rather than lose it.
          if (this.#shown && turn === this.#shown.id) this.#render();
        }
      });
      observer.observe({ type: "long-animation-frame" });
      this.#observer = observer;
    } catch {
      /* Unsupported: the frame counts still work. */
    }
  }

  /**
   * Stop observing, and take the readout off the page.
   *
   * Called from `Book.destroy`, which used not to touch this at all — so tearing a book down
   * left the observer attached and its callback holding the whole monitor. Two books opened
   * in one document then logged every long frame twice, attributed to two different turn
   * numbering schemes, which is worse than not logging it: the instrument disagreed with
   * itself and the first suspicion fell on the fold.
   *
   * The node is removed as well as the observer. `Flipbook.destroy` empties the root, but a
   * `Book` mounted on its own — which is what the harnesses in `scripts/` do — has no such
   * owner, and the overlay would sit there over the next one.
   */
  destroy(): void {
    this.#observer?.disconnect();
    this.#observer = null;
    this.#node?.remove();
    this.#node = null;
    this.#slow = [];
    this.#open = null;
    this.#shown = null;
  }

  /** Which turn's window this long frame falls in, if any. */
  #turnFor(slow: SlowFrame): number | null {
    for (const turn of [this.#open, this.#shown]) {
      if (!turn) continue;
      const until = turn.end > 0 ? turn.end + (turn.commit ?? 0) + BUDGET_MS * 2 : Infinity;
      if (slow.end >= turn.start && slow.start <= until) return turn.id;
    }
    return null;
  }

  /**
   * Call once per painted frame of a fold.
   *
   * `driven` is true when the frame came from the tween rather than from pointer movement
   * — the caller knows which, and it is the difference between a dropped frame and a
   * pause.
   */
  sample(driven: boolean): void {
    if (!this.enabled) return;
    const now = performance.now();

    if (!this.#open) {
      this.#turns += 1;
      this.#open = {
        id: this.#turns,
        start: now,
        end: 0,
        handoff: null,
        first: null,
        steady: [],
        drag: [],
        dropped: 0,
        worst: 0,
        worstFrom: 0,
        worstTo: 0,
        commit: null,
      };
      this.#last = now;
      this.#wasDragging = !driven;
      return;
    }

    const turn = this.#open;
    const delta = now - this.#last;
    const handedOff = driven && this.#wasDragging;
    this.#wasDragging = !driven;
    this.#last = now;

    if (handedOff) {
      // Neither side's frame time: the pointer's last frame to the tween's first. Counted
      // as a tween frame it made every released drag look like it dropped one.
      turn.handoff = delta;
      return;
    }

    if (!driven) {
      // A pause longer than this is a hand resting, not a frame.
      if (delta < GESTURE_MS) turn.drag.push(delta);
      return;
    }

    // No upper guard on a tween gap. A tween's frames are contiguous by construction, so
    // a large gap is the thing being hunted rather than a gesture boundary — the old
    // guard discarded anything over 500ms, which is to say it hid the worst cases.
    if (turn.first === null) turn.first = delta;
    else turn.steady.push(delta);
    if (delta > BUDGET_MS * 1.5) turn.dropped += 1;
    if (delta > turn.worst) {
      turn.worst = delta;
      turn.worstFrom = now - delta;
      turn.worstTo = now;
    }
  }

  /** Call when a fold settles, before the commit does its work. */
  report(): void {
    if (!this.enabled || !this.#node || !this.#open) return;
    this.#open.end = this.#last;
    this.#shown = this.#open;
    this.#open = null;
    this.#last = 0;
    this.#wasDragging = false;
    this.#commitAt = performance.now();
    this.#render();
  }

  /**
   * Call at the end of the commit.
   *
   * The commit is the frame that lands the page and mounts the next spread, and it is not
   * one of the tween's frames — `report` runs before any of that work. Measuring it needs
   * a second mark, and it is worth having its own: the difference between "the turn was
   * slow" and "the landing was slow" is the difference between two different fixes.
   */
  commitDone(): void {
    if (!this.enabled || !this.#shown || this.#commitAt === 0) return;
    this.#shown.commit = performance.now() - this.#commitAt;
    this.#commitAt = 0;
    this.#render();
  }

  #render(): void {
    const turn = this.#shown;
    if (!this.#node || !turn) return;
    const tween = turn.first === null ? turn.steady : [turn.first, ...turn.steady];
    if (tween.length === 0 && turn.drag.length === 0) return;

    const stat = (frames: number[]) => {
      const sorted = [...frames].sort((a, b) => a - b);
      return {
        median: sorted[Math.floor(sorted.length / 2)] ?? 0,
        p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      };
    };
    const ms = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}ms`);

    const lines: string[] = [];
    const { median, p95 } = stat(tween);
    lines.push(
      `turn ${turn.id} · tween ${tween.length} frames · med ${median.toFixed(1)}ms · ` +
        `p95 ${p95.toFixed(1)}ms · worst ${turn.worst.toFixed(1)}ms · ${turn.dropped} dropped`,
    );

    const phases = [`first ${ms(turn.first)}`, `handoff ${ms(turn.handoff)}`, `commit ${ms(turn.commit)}`];
    if (turn.drag.length > 0) {
      // No drop count on purpose. These frames are paced by a hand, and the only honest
      // thing to say about them is how fast the hand asked.
      phases.push(`drag ${turn.drag.length} frames ${stat(turn.drag).median.toFixed(1)}ms apart`);
    }
    lines.push(phases.join(" · "));

    if (turn.dropped > 0) lines.push(this.#explain(turn));

    this.#node.replaceChildren();
    for (const [i, text] of lines.entries()) {
      const row = document.createElement("div");
      if (i > 0) row.className = i === lines.length - 1 && turn.dropped > 0 ? "fb-perf__why" : "fb-perf__phases";
      row.textContent = text;
      this.#node.append(row);
    }
    this.#node.classList.toggle("is-bad", p95 > BUDGET_MS * 1.5);
  }

  /**
   * What the worst gap of this turn was spent on.
   *
   * Matched to the gap's own window rather than to the turn's, because a turn can contain
   * both a long main-thread frame and a separate stall with nothing on the main thread at
   * all, and reporting the first as the explanation for the second is how an afternoon
   * gets spent optimising the wrong path.
   */
  #explain(turn: TurnRecord): string {
    const inGap = this.#slow.filter((s) => s.end >= turn.worstFrom && s.start <= turn.worstTo);
    if (inGap.length === 0) {
      const elsewhere = this.#slow.some(
        (s) => s.end >= turn.start && s.start <= turn.end + (turn.commit ?? 0),
      );
      return (
        `worst gap ${turn.worst.toFixed(0)}ms had no main-thread work — raster / image decode / GPU` +
        (elsewhere ? " (a long frame did occur elsewhere in this turn)" : "")
      );
    }
    const worst = inGap.reduce((a, b) => (b.total > a.total ? b : a));
    const when = worst.start > turn.end ? "landing" : "mid-turn";
    return (
      `worst gap ${turn.worst.toFixed(0)}ms — ${when}, main thread ${worst.total.toFixed(0)}ms: ` +
      `task ${worst.task.toFixed(0)} · callbacks ${worst.callbacks.toFixed(0)} · ` +
      `style+layout ${worst.layout.toFixed(0)}${worst.culprit ? ` ← ${worst.culprit}` : ""}`
    );
  }
}
