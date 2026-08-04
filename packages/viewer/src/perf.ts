/**
 * Frame-time readout for the fold.
 *
 * Smoothness complaints are unactionable without numbers — "laggy" can mean
 * dropped frames, a slow tween, or input latency, and the fixes are different.
 * Enable with `?debug=perf` on any book URL.
 *
 * Costs nothing when off: the overlay is never constructed and `sample()`
 * returns immediately.
 *
 * Tweened and dragged frames are counted apart, and that separation is the whole
 * point of this file rather than a detail of it. A tween drives itself: it asks for a
 * frame every vsync, so a gap between two of them is the renderer missing a deadline
 * and is worth reporting as dropped. A drag does not — the fold renders when the
 * pointer moves, so every pause of a hand becomes a gap, and counting those as drops
 * reports the person as a performance problem. Mixed together they produced "117ms
 * worst, 9 dropped" for a fold that never missed anything; the hand had simply
 * hesitated. The first honest thing to do with an instrument that cannot tell those
 * apart is to fix the instrument.
 */

const BUDGET_MS = 16.7;
/** Beyond this a gap is a new gesture rather than a slow frame. */
const GESTURE_MS = 500;

export class PerfMonitor {
  readonly enabled: boolean;
  #node: HTMLElement | null = null;
  #last = 0;
  /** Frames the tween asked for. Gaps here are the renderer's fault. */
  #tween: number[] = [];
  /** Frames a moving pointer asked for. Gaps here are mostly the hand. */
  #drag: number[] = [];
  #dropped = 0;
  #worst = 0;
  /** The worst long animation frame seen, already broken down. */
  #loaf: string | null = null;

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
   * what to do about it. This has already cost real time: a stall reproducing on one
   * machine and not another showed zero long tasks and nothing in a CPU profile, because
   * the work was not JavaScript at all — a timeline trace found image decode and raster.
   * Neither of those instruments is something a person can be asked to run.
   *
   * `long-animation-frame` is, because the page can observe it itself. Its three spans
   * tile the frame — tasks before rendering, callbacks such as rAF, then style and layout
   * — so a long *main-thread* frame is always fully accounted for.
   *
   * Which makes its silence the more useful half. LoAF ends at presentation-ready and
   * knows nothing about raster, image decode or GPU upload, so a frame lost to those
   * produces no entry at all. Dropped frames with no entry beside them is therefore a
   * positive result, not a gap in the data: the time went somewhere JavaScript cannot
   * reach, and tuning JavaScript will not move it. `report` says so explicitly rather
   * than leaving an empty space to interpret.
   */
  #watchLongFrames(): void {
    if (typeof PerformanceObserver === "undefined") return;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const raw of list.getEntries()) {
          const entry = raw as PerformanceEntry & {
            renderStart?: number;
            styleAndLayoutStart?: number;
            blockingDuration?: number;
            scripts?: Array<{ name?: string; duration?: number; sourceURL?: string }>;
          };
          const total = entry.duration;
          if (total < 50) continue;

          const start = entry.startTime;
          const render = entry.renderStart ?? 0;
          const styleAndLayout = entry.styleAndLayoutStart ?? 0;
          const scriptMs = render > 0 ? render - start : total;
          const preLayoutMs = render > 0 && styleAndLayout > 0 ? styleAndLayout - render : 0;
          const layoutMs = styleAndLayout > 0 ? start + total - styleAndLayout : 0;
          const worst = (entry.scripts ?? [])
            .slice()
            .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))[0];

          const line =
            `main thread ${total.toFixed(0)}ms — task ${scriptMs.toFixed(0)} · ` +
            `callbacks ${preLayoutMs.toFixed(0)} · style+layout ${layoutMs.toFixed(0)}` +
            (worst?.sourceURL || worst?.name
              ? `  ← ${(worst.sourceURL ?? worst.name ?? "").split("/").pop()}`
              : "");
          this.#loaf = line;
          // Logged as well as shown: the overlay keeps only the worst one, and a report of
          // this needs the whole sequence rather than the survivor.
          console.info(`[flipbook] ${line}`, entry);
        }
      });
      // Chrome 123+. Older browsers simply get the frame counts, which is what they had.
      observer.observe({ type: "long-animation-frame", buffered: true });
    } catch {
      /* Unsupported: the frame counts still work. */
    }
  }

  /**
   * Call once per painted frame of a fold.
   *
   * `driven` is true when the frame came from the tween rather than from pointer
   * movement — the caller knows which, and it is the difference between a dropped
   * frame and a pause.
   */
  sample(driven: boolean): void {
    if (!this.enabled) return;

    const now = performance.now();
    if (this.#last) {
      const delta = now - this.#last;
      if (delta < GESTURE_MS) {
        if (driven) {
          this.#tween.push(delta);
          if (this.#tween.length > 240) this.#tween.shift();
          if (delta > BUDGET_MS * 1.5) this.#dropped++;
          this.#worst = Math.max(this.#worst, delta);
        } else {
          this.#drag.push(delta);
          if (this.#drag.length > 240) this.#drag.shift();
        }
      }
    }
    this.#last = now;
  }

  /** Call when a fold settles. */
  report(): void {
    if (!this.enabled || !this.#node) return;
    if (this.#tween.length === 0 && this.#drag.length === 0) return;

    const stat = (frames: number[]) => {
      const sorted = [...frames].sort((a, b) => a - b);
      return {
        median: sorted[Math.floor(sorted.length / 2)] ?? 0,
        p95: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      };
    };

    const parts: string[] = [];
    if (this.#tween.length > 0) {
      const { median, p95 } = stat(this.#tween);
      parts.push(
        `tween ${(1000 / median).toFixed(0)}fps · ${median.toFixed(1)}ms med · ` +
          `${p95.toFixed(1)}ms p95 · ${this.#worst.toFixed(0)}ms worst · ` +
          `${this.#dropped} dropped / ${this.#tween.length}`,
      );
    }
    if (this.#drag.length > 0) {
      // No drop count on purpose. These frames are paced by a hand, and the only
      // honest thing to say about them is how fast the hand asked.
      const { median } = stat(this.#drag);
      parts.push(`drag ${this.#drag.length} frames · ${median.toFixed(1)}ms apart`);
    }

    this.#node.textContent = parts.join("   |   ");
    // On its own line: an explanation of the numbers above, not another number. Shown
    // whenever frames were dropped, because "no long main-thread frame" is as much of an
    // answer as a breakdown is — see `#watchLongFrames`.
    if (this.#dropped > 0) {
      const detail = document.createElement("div");
      detail.className = "fb-perf__why";
      detail.textContent =
        this.#loaf ??
        "no long main-thread frame — the time went to raster / image decode / GPU";
      this.#node.append(detail);
    }
    this.#node.classList.toggle(
      "is-bad",
      this.#tween.length > 0 && stat(this.#tween).p95 > BUDGET_MS * 1.5,
    );

    this.#tween = [];
    this.#drag = [];
    this.#dropped = 0;
    this.#worst = 0;
    this.#last = 0;
    this.#loaf = null;
  }
}
