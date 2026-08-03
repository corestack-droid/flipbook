/**
 * The page-turn sound.
 *
 * Synthesised rather than sampled. A recording would mean an asset to fetch, a
 * licence to track and a format to fall back from, for perhaps 40KB — and paper
 * rustle is filtered noise with an envelope, which is a few lines of WebAudio
 * and no bytes at all. It also means every turn differs slightly, where one
 * sample repeated forty times becomes a tic.
 *
 * `controls.sound` defaults false and stays that way: unexpected audio from a
 * document embedded in someone else's page is a bug, not a feature.
 */

/** Noise longer than a turn, so each burst can start at a different offset. */
const BUFFER_SECONDS = 1;

export class PageSound {
  #context: AudioContext | null = null;
  #noise: AudioBuffer | null = null;
  #failed = false;

  /**
   * Built on first use, never at load.
   *
   * Browsers refuse to start an AudioContext outside a user gesture, and a
   * suspended one left lying around shows up as an audio indicator on the tab
   * for a book nobody asked to make noise.
   */
  #ready(): boolean {
    if (this.#failed) return false;
    if (this.#context) return true;
    try {
      const Ctor = window.AudioContext ?? (window as unknown as {
        webkitAudioContext?: typeof AudioContext;
      }).webkitAudioContext;
      if (!Ctor) throw new Error("no AudioContext");

      const context = new Ctor();
      const frames = Math.floor(context.sampleRate * BUFFER_SECONDS);
      const buffer = context.createBuffer(1, frames, context.sampleRate);
      const channel = buffer.getChannelData(0);
      // Brown-ish noise: white noise integrated, which drops the hiss and lands
      // much closer to paper than a raw white burst.
      let last = 0;
      for (let i = 0; i < frames; i++) {
        const white = Math.random() * 2 - 1;
        last = (last + 0.02 * white) / 1.02;
        channel[i] = last * 3.5;
      }
      this.#context = context;
      this.#noise = buffer;
      return true;
    } catch {
      this.#failed = true;
      return false;
    }
  }

  /** @param intensity 0–1; a flick is louder than a nudge. */
  play(intensity = 1): void {
    if (!this.#ready()) return;
    const context = this.#context!;
    if (context.state === "suspended") void context.resume();

    const now = context.currentTime;
    const duration = 0.16 + Math.random() * 0.06;

    const source = context.createBufferSource();
    source.buffer = this.#noise;
    source.loop = true;
    // A different slice each turn, so repeated turns do not sound identical.
    const offset = Math.random() * (BUFFER_SECONDS - duration);

    // The sweep is what makes it read as a sheet moving past rather than a
    // click: the band opens as the page accelerates and closes as it lands.
    const band = context.createBiquadFilter();
    band.type = "bandpass";
    band.frequency.setValueAtTime(700, now);
    band.frequency.exponentialRampToValueAtTime(2600, now + duration * 0.45);
    band.frequency.exponentialRampToValueAtTime(900, now + duration);
    band.Q.value = 0.8;

    const gain = context.createGain();
    const peak = 0.16 * Math.min(1, Math.max(0.2, intensity));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peak, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    source.connect(band).connect(gain).connect(context.destination);
    source.start(now, offset, duration);
    source.stop(now + duration + 0.02);
  }

  destroy(): void {
    void this.#context?.close().catch(() => {});
    this.#context = null;
    this.#noise = null;
  }
}
