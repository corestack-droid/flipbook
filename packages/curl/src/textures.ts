/**
 * Page textures: upload, reuse, eviction.
 *
 * The rule that matters here is not in the code, it is in when the code is called:
 * **upload at rest, never on the first frame of a turn.** The viewer has already
 * paid for that lesson twice at the DOM level — the `opacity: 0.001` rule in
 * `styles.css` exists because Chrome declined to raster a fully transparent flap
 * and then rastered it on the first frame of every turn, measured at a 573ms frame.
 * A `texImage2D` of a 1600px page on that frame is the same mistake with a bigger
 * constant. `book.ts` uploads from `#warm`, off the critical path, and this class
 * enforces the other half by refusing an upload while a turn is live.
 */

/**
 * Decode a page off the main thread, ready to be uploaded cheaply.
 *
 * `texImage2D` from an `<img>` is not the memcpy it looks like, even when the element is already
 * `complete`. Measured on a 1600×2265 page: **12.0ms** on the main thread from an `<img>`, against
 * **2.6ms** from an `ImageBitmap` — a 4.6x difference, and 12ms is most of a frame. Warming six faces
 * costs 72ms blocking one way and 16ms the other.
 *
 * **The decode has to start from the bytes, not from the element.** This used to call
 * `createImageBitmap(image)` on the belief that it decodes on a browser thread. For an
 * `HTMLImageElement` Chrome does not: measured on the production build, the call blocks for
 * **14–23ms** per 1600×2071 page and returns with its promise already settled — the whole decode,
 * synchronously, on the main thread, with or without the options below. The upload got cheaper
 * and the decode moved into the idle warm, where a trace found it as 29–45ms of "Decode Image"
 * inside every post-landing callback: long frames of 41–59ms after each turn (one of 275ms), and
 * a stutter for a reader who turned again inside them. The reference product had none in 15 turns.
 *
 * Handed a `Blob` of the same bytes, the call returns in ~0ms and decodes elsewhere. The bytes are
 * the ones the `<img>` just loaded — page rasters are `immutable` under their stamped URL — so the
 * fetch is answered from the HTTP cache rather than the network, and it carries the cookie a
 * protected book's assets check. `currentSrc` first, because it is the srcset candidate the display
 * chose and the one `book.ts` keys the texture on.
 *
 * Returns null rather than throwing whenever the bytes cannot be had or will not decode — a fetch
 * a CSP refuses, an asset origin without CORS, a 404 — and the caller then uploads from the
 * element, which is the slower path every page took before this, not a broken one.
 *
 * Takes a URL as readily as an element. The bytes are all the decode needs, and requiring a mounted
 * `<img>` tied the canvas to the page pool, which is built only between turns: a reader turning
 * back to back left no gap for it, and every turn opened onto pages with only their blur
 * placeholder uploaded. With no element there is nothing to fall back to, so null there means
 * "not yet", and the warm asks again.
 */
export async function decodeForUpload(source: HTMLImageElement | string): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== "function") return null;
  const url = typeof source === "string" ? source : source.currentSrc || source.src;
  try {
    const response = await fetch(url, { cache: "force-cache" });
    if (!response.ok) return null;
    const bytes = await response.blob();
    /*
     * `premultiplyAlpha: "none"` deliberately.
     *
     * The context is created with `premultipliedAlpha: true` and the fragment shader premultiplies at
     * the end, so a bitmap arriving already premultiplied would be premultiplied twice — invisible on
     * an opaque page and wrong the moment anything has a soft edge.
     *
     * `colorSpaceConversion: "none"` for the same class of reason: the texture is `SRGB8_ALPHA8` and
     * the sampler does the sRGB→linear step. A bitmap converted on the way in would arrive already
     * converted and be converted again.
     */
    return await createImageBitmap(bytes, {
      premultiplyAlpha: "none",
      colorSpaceConversion: "none",
    });
  } catch {
    return null;
  }
}

/**
 * How many page textures to keep.
 *
 * Lower than the built-page pool's 24 on purpose: a pooled page is some DOM and a decoded image the
 * browser was keeping anyway, where a texture is a few megabytes of VRAM per page that nothing else
 * shares.
 */
export const TEXTURE_LIMIT = 8;

export interface TextureCacheOptions {
  gl: WebGL2RenderingContext;
}

export class TextureCache {
  readonly #gl: WebGL2RenderingContext;
  readonly #limit: number;
  /** Page index → texture, in least-recently-used order (Map keeps insertion order). */
  readonly #live = new Map<number, WebGLTexture>();
  /**
   * Which image each resident texture was uploaded from.
   *
   * Page index alone is not enough to say a texture is current. The same page is served at
   * three resolutions — `compact` at 1x, `screen` at 2x, `zoom` when magnified — and
   * `setResolution` swaps the `<img>`'s source underneath. Keyed on index only, a magnified
   * page would keep the texture it was uploaded with at fit size and come out soft against
   * the DOM page it replaces, which is precisely the thing zooming is for.
   */
  readonly #from = new Map<number, string>();
  /**
   * Textures whose page was evicted, kept for the next upload.
   *
   * Deleting and recreating a texture object costs a driver allocation on a frame
   * that is already doing an upload; re-specifying an existing one does not.
   */
  readonly #spare: WebGLTexture[] = [];
  #frozen = false;
  /** Pages a live turn needs, which the freeze does not apply to. */
  #exempt = new Set<number>();

  constructor(options: TextureCacheOptions) {
    this.#gl = options.gl;
    this.#limit = TEXTURE_LIMIT;
  }

  /**
   * Refuse uploads until further notice, except for the pages a live turn is actually about.
   *
   * The freeze exists so the *speculative* warm cannot run a `texImage2D` of a 1600px page on the
   * opening frame of a turn — the lesson `styles.css` records as a 573ms frame. That reasoning is
   * right for pages a turn might need next and wrong for the pages it is turning right now.
   *
   * Frozen without exemptions, the faces of the destination spread cannot be uploaded during the
   * turn at all, so a turn that starts before the warm reached them is *guaranteed* to draw them as
   * flat paper for its whole duration and only recover on the next idle pass. That is not a
   * degradation a reader fails to notice; it is the blank spread, reported twice.
   *
   * So the exempt set is the turn's own four faces. Uploading one of those mid-turn can cost a
   * frame; drawing the wrong thing costs the entire turn, and after the warm's retry landed this is
   * a fallback path rather than the common one.
   */
  freeze(exempt: readonly number[] = []): void {
    this.#frozen = true;
    this.#exempt = new Set(exempt.filter((index) => index >= 0));
  }

  thaw(): void {
    this.#frozen = false;
    this.#exempt.clear();
  }

  /** Is this page missing, or resident at a different resolution than `from`? */
  stale(index: number, from: string): boolean {
    return !this.#live.has(index) || this.#from.get(index) !== from;
  }

  /** The texture for a page, marked as most recently used. Null if absent. */
  get(index: number): WebGLTexture | null {
    const texture = this.#live.get(index);
    if (!texture) return null;
    // Re-insert to move it to the young end of the Map's ordering.
    this.#live.delete(index);
    this.#live.set(index, texture);
    return texture;
  }

  /**
   * Upload a decoded page image.
   *
   * `source` is the `<img>` `pages.ts` already built and the browser has already
   * decoded — never a fresh fetch. Returns false if the upload was declined, so a
   * caller warming pages can try again after the commit.
   */
  upload(index: number, source: TexImageSource, from = ""): boolean {
    if (this.#frozen && !this.#exempt.has(index)) return false;

    const gl = this.#gl;
    const existing = this.#live.get(index);
    const texture = existing ?? this.#spare.pop() ?? gl.createTexture();
    if (!texture) return false;

    /*
     * Unit 0 first. `bindTexture` acts on whichever unit is active, and the last `draw()` left that
     * as unit 1 — so an upload was quietly rebinding a face's unit behind the renderer's back. It
     * has never produced a wrong pixel only because every draw rebinds all three units anyway,
     * which is a coincidence rather than a guarantee.
     */
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    /*
     * `SRGB8_ALPHA8`, and this is a correctness requirement rather than a nicety.
     *
     * With this internal format the hardware decodes sRGB → linear on every fetch,
     * including inside the bilinear filter, so lighting multiplies light against
     * light rather than against gamma-encoded bytes. Lit in the wrong space, a
     * curl's shading is too dark in the midtones and no amount of tuning the
     * constants in §4 fixes it — it fixes it at one brightness.
     *
     * The other end of the pipe is `leaf.frag`'s explicit encode back to sRGB. Both
     * halves or neither: sRGB in with no encode out washes the page out, and an
     * encode out with a plain `RGBA8` texture doubles the gamma.
     */
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, source);

    /*
     * No mipmaps. Twice measured, and the second time corrected the first.
     *
     * The defect that argues for them is real: a 1600-wide page lands on about 636 device pixels of
     * backing store at a fitted 1360×900 — 2.52x minification — so a single bilinear tap samples one
     * texel in six, and which six shifts as the geometry moves. That is what makes text and hairline
     * rules crawl. `antialias: true` on the context does nothing for it; MSAA antialiases geometry
     * edges, and a page interior is not an edge.
     *
     * **The first investigation attributed the wrong cause, and the note here said so as fact for
     * some time.** It recorded that `generateMipmap` on an `SRGB8_ALPHA8` texture averages
     * sRGB-encoded bytes rather than linear light, losing two thirds of a stop of midtone contrast
     * per level — so the chain was built by hand instead, in a Worker, in linear light. Then the
     * mechanism was finally measured rather than assumed. `npm run curl:mipcheck` generates a 2×2
     * black/white checker down one level and reads it back through a framebuffer attachment:
     *
     *   SRGB8_ALPHA8   188     decoded to linear, averaged, re-encoded — correct
     *   RGBA8          128     averaged as stored — correct, no sRGB semantics to honour
     *
     * 188 is the right answer. There was no arithmetic error to recover, and `npm run curl:alias`
     * confirms the consequence: a hand-built linear chain lands within 0.06–0.23 RMS of the driver's
     * and is slightly worse at two minifications. That implementation is kept as a patch rather than
     * as code — `patches/linear-mip-chain.patch`, 4.9kb raw and a Worker — because carrying it
     * permanently to insure against a case measured absent is not worth it. If `curl:mipcheck` ever
     * reports 128 on some driver, the insurance is one `git apply` away.
     *
     * What that leaves genuinely open is whether *any* mip chain should be on, which neither of
     * those tools can answer. Both score worse than no chain against a lanczos reference, by 0.5–1.2
     * RMS — trilinear is blurrier than a correctly sized resample, and a static fidelity metric
     * punishes blur harder than the sparse errors of undersampling. The defect is temporal and every
     * frame those tools score is still. Settling it needs a moving picture and something to compare
     * it against; see `npm run curl:motion`.
     *
     * Anisotropic filtering goes with them either way: it needs a chain to select from, and does
     * nothing beside a `LINEAR` minification filter.
     */
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // Clamped, so the fore-edge rim in §4 samples paper rather than wrapping round
    // to the far side of the page.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.#live.delete(index);
    this.#live.set(index, texture);
    this.#from.set(index, from);
    this.#evict();
    return true;
  }

  #evict(): void {
    while (this.#live.size > this.#limit) {
      const oldest = this.#live.keys().next();
      if (oldest.done) return;
      const texture = this.#live.get(oldest.value)!;
      this.#live.delete(oldest.value);
      this.#from.delete(oldest.value);
      this.#spare.push(texture);
    }
  }

  /** Page indices currently resident, oldest first. For tests and diagnostics. */
  resident(): number[] {
    return [...this.#live.keys()];
  }

  destroy(): void {
    const gl = this.#gl;
    for (const texture of this.#live.values()) gl.deleteTexture(texture);
    for (const texture of this.#spare) gl.deleteTexture(texture);
    this.#live.clear();
    this.#from.clear();
    this.#spare.length = 0;
  }
}
