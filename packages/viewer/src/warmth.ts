/**
 * Keeps the curl's GPU state warm while a reader is with the book.
 *
 * After a few seconds without a curled frame, the first curled frames of the next turn cost the
 * GPU about 100ms — measured 2026-12-02, on the renderer alone as well as in the viewer, and on
 * every turn for a reader who looks at a spread for more than a few seconds: 4 of 4 at 12s apart,
 * 3 of 3 at 7s, 1 of 3 at 2.5s. Where the canvas is a display overlay the compositor waits for that
 * work, so the turn stutters 33–100ms around its third frame. It is not the GPU's clock (unrelated
 * drawing beforehand did not help) and not the shadow targets alone (running the shadow passes
 * offscreen did not help); one curled frame drawn and replaced by the resting frame does, for at
 * least 1.5s and not for 3.
 *
 * So: one warm-up a beat after the reader does anything, then one every `EVERY_MS` until they have
 * done nothing for `ACTIVE_MS`. Stopping matters as much as starting — a book left open on a laptop
 * should not wake its GPU forever. The first turn after a long absence still pays once.
 */
export const EVERY_MS = 1200;
/**
 * How long after the waking input the first warm-up waits. That input is often the one starting a
 * turn — a key, a press on a corner — and a warm-up in its own task queues a curled frame of GPU work
 * in front of the turn's first frame. A beat later the turn is in flight and `canWarm` declines.
 */
export const FIRST_MS = 150;
export const ACTIVE_MS = 20_000;

export interface CurlWarmthOptions {
  /** Draw one curled frame and put the resting frame back. */
  warm: () => void;
  /** False mid-turn, under a lifted corner, in a hidden tab, or with no curl to warm. */
  canWarm: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export class CurlWarmth {
  readonly #warm: () => void;
  readonly #canWarm: () => boolean;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => number;
  readonly #clearTimer: (id: number) => void;
  #lastInput = -Infinity;
  #timer = 0;
  #destroyed = false;

  constructor(options: CurlWarmthOptions) {
    this.#warm = options.warm;
    this.#canWarm = options.canWarm;
    this.#now = options.now ?? (() => performance.now());
    this.#setTimer =
      options.setTimer ?? ((fn, ms) => setTimeout(fn, ms) as unknown as number);
    this.#clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
  }

  /** The reader did something. Cheap enough to call on every pointer move. */
  input(): void {
    if (this.#destroyed) return;
    this.#lastInput = this.#now();
    // Already on its cadence: the input has extended the window, and that is all it needs to do.
    if (this.#timer) return;
    this.#timer = this.#setTimer(this.#tick, FIRST_MS);
  }

  #tick = (): void => {
    this.#timer = 0;
    if (this.#destroyed) return;
    if (this.#now() - this.#lastInput > ACTIVE_MS) return;
    if (this.#canWarm()) this.#warm();
    this.#timer = this.#setTimer(this.#tick, EVERY_MS);
  };

  destroy(): void {
    this.#destroyed = true;
    if (this.#timer) this.#clearTimer(this.#timer);
    this.#timer = 0;
  }
}
