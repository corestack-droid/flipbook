import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { CurlWarmth, EVERY_MS, FIRST_MS } from "./warmth.js";

/**
 * Keeping the curl warm while a reader is with the book.
 *
 * Measured 2026-12-02: after a few seconds without a curled frame, the first curled frames cost the
 * GPU about 100ms and the turn stutters around its third frame — every turn, for a reader who looks
 * at a spread for more than a few seconds (4 of 4 at 12s apart, 1 of 3 at 2.5s). One curled frame
 * drawn and immediately replaced by the resting frame keeps it warm for at least 1.5s and not for 3.
 * So the warm-up repeats at 1.2s while the reader is active, and stops once they are not, rather
 * than keep a GPU awake for a book nobody is touching.
 */

function rig(canWarm = () => true) {
  let now = 0;
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  let next = 1;
  let warms = 0;
  const warmth = new CurlWarmth({
    warm: () => warms++,
    canWarm,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = next++;
      timers.push({ id, at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => {
      const at = timers.findIndex((t) => t.id === id);
      if (at >= 0) timers.splice(at, 1);
    },
  });
  return {
    warmth,
    warms: () => warms,
    pending: () => timers.length,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (!due || due.at > until) break;
        timers.shift();
        now = due.at;
        due.fn();
      }
      now = until;
    },
  };
}

describe("CurlWarmth", () => {
  it("warms shortly after the reader does something — not in the same moment", () => {
    /*
     * The input that wakes it is often the one that starts a turn — a key, a press on a corner —
     * and a warm-up drawn in that same task queues a curled frame of GPU work right in front of the
     * turn's first frame. A beat later the turn is in flight, `canWarm` says no, and the turn's own
     * frames are doing the warming.
     */
    const r = rig();
    r.warmth.input();
    strictEqual(r.warms(), 0, "nothing in the input's own task");
    r.advance(FIRST_MS);
    strictEqual(r.warms(), 1);
  });

  it("keeps it warm every 1.2s while the reader stays", () => {
    const r = rig();
    r.warmth.input();
    r.advance(FIRST_MS + 5 * EVERY_MS);
    // A beat after the input, then every 1.2s.
    strictEqual(r.warms(), 6);
  });

  it("does not pile up warm-ups when input keeps arriving", () => {
    const r = rig();
    for (let t = 0; t < FIRST_MS + 2 * EVERY_MS; t += 16) {
      r.warmth.input();
      r.advance(16);
    }
    // A pointer moving every frame is still one warm-up per 1.2s, the first a beat after it began.
    strictEqual(r.warms(), 3);
    strictEqual(r.pending(), 1, "and only ever one timer armed");
  });

  it("stops once the reader has been away for 20s, and leaves no timer behind", () => {
    const r = rig();
    r.warmth.input();
    r.advance(60_000);
    const settled = r.warms();
    r.advance(60_000);
    strictEqual(r.warms(), settled, "no warm-ups for a book nobody is touching");
    strictEqual(r.pending(), 0);
    strictEqual(settled <= Math.ceil(20_000 / 1200) + 1, true, `warmed ${settled} times in an idle minute`);
  });

  it("starts again on the next input after stopping", () => {
    const r = rig();
    r.warmth.input();
    r.advance(60_000);
    const before = r.warms();
    r.warmth.input();
    r.advance(FIRST_MS);
    strictEqual(r.warms(), before + 1);
  });

  it("skips a warm-up the book cannot take — mid-turn, a lifted corner, a hidden tab", () => {
    let ok = false;
    const r = rig(() => ok);
    r.warmth.input();
    r.advance(3000);
    strictEqual(r.warms(), 0);
    ok = true;
    r.advance(1200);
    strictEqual(r.warms(), 1, "and carries on once it can");
  });

  it("stops everything on destroy", () => {
    const r = rig();
    r.warmth.input();
    r.advance(FIRST_MS);
    r.warmth.destroy();
    strictEqual(r.pending(), 0);
    r.warmth.input();
    r.advance(FIRST_MS);
    strictEqual(r.warms(), 1, "a destroyed warmth does nothing");
  });
});
