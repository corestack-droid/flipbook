/**
 * Frame-time readout for the fold.
 *
 * Smoothness complaints are unactionable without numbers — "laggy" can mean
 * dropped frames, a slow tween, or input latency, and the fixes are different.
 * Enable with `?debug=perf` on any book URL.
 *
 * Costs nothing when off: the overlay is never constructed and `sample()`
 * returns immediately.
 */

const BUDGET_MS = 16.7;

export class PerfMonitor {
  readonly enabled: boolean;
  #node: HTMLElement | null = null;
  #last = 0;
  #frames: number[] = [];
  #dropped = 0;
  #worst = 0;

  constructor(root: HTMLElement) {
    this.enabled =
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).get("debug") === "perf";
    if (!this.enabled) return;

    this.#node = document.createElement("div");
    this.#node.className = "fb-perf";
    this.#node.textContent = "drag a corner…";
    root.append(this.#node);
  }

  /** Call once per painted frame of a fold. */
  sample(): void {
    if (!this.enabled) return;

    const now = performance.now();
    if (this.#last) {
      const delta = now - this.#last;
      // A gap this large is a new gesture, not a dropped frame.
      if (delta < 500) {
        this.#frames.push(delta);
        if (this.#frames.length > 120) this.#frames.shift();
        if (delta > BUDGET_MS * 1.5) this.#dropped++;
        this.#worst = Math.max(this.#worst, delta);
      }
    }
    this.#last = now;
  }

  /** Call when a fold settles. */
  report(): void {
    if (!this.enabled || !this.#node || this.#frames.length === 0) return;

    const sorted = [...this.#frames].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];

    this.#node.textContent = [
      `${(1000 / median).toFixed(0)} fps median`,
      `${median.toFixed(1)}ms med`,
      `${p95.toFixed(1)}ms p95`,
      `${this.#worst.toFixed(0)}ms worst`,
      `${this.#dropped} dropped / ${this.#frames.length}`,
    ].join("  ·  ");
    this.#node.classList.toggle("is-bad", p95 > BUDGET_MS * 1.5);

    this.#frames = [];
    this.#dropped = 0;
    this.#worst = 0;
    this.#last = 0;
  }
}
