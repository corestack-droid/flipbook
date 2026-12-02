/**
 * The renderer's browser harness. Two modes, driven by `?mode=`.
 *
 * `colour` (§7) draws one page image twice into the same box — once as the `<img>`
 * the viewer renders today, once as a flat mesh — so the two can be diffed. This is
 * the gate everything downstream is judged against, and it is deliberately the first
 * thing built: the commit handoff hides and shows a canvas over a DOM page sixty
 * times a second, and if the two disagree by a few grey levels the reader sees a
 * flash at every turn. The viewer has had exactly that reported once already.
 *
 * `book` draws a spread with a turning leaf, driven either by dragging a corner or by
 * `window.curlAt(p, dir)` for a shot at an exact progress. Progress is *held*, not
 * animated, for the same reason `visual.mjs` holds it: a tween sampled at a
 * wall-clock moment lands somewhere different on every machine, so its pixels cannot
 * be compared to anything.
 *
 * Not part of the shipped bundle — `book.ts` never imports it.
 */
import { CurlRenderer, radius, type CurlFaces } from "./src/index.js";
import {
  bind,
  cornerX,
  arcY,
  progressFrom,
  type Direction,
  type PageSize,
  type TurnState,
} from "@flipbook/fold";

declare global {
  interface Window {
    curlProbe?: {
      ok: boolean;
      reason?: string;
      width: number;
      height: number;
      /** Design-unit page size, so a caller can convert a corner to a pointer. */
      page?: PageSize;
      state?: unknown;
    };
    /** colour mode: which of the two renderings is visible. */
    curlShow?: (which: "dom" | "gl") => void;
    /** book mode: hold the turn at an exact progress and report what was drawn. */
    curlAt?: (p: number, dir: Direction) => unknown;
    /** book mode: select the shader's diagnostic output. See CurlRenderer.setDebug. */
    curlDebug?: (level: 0 | 1 | 2) => void;
  }
}

const params = new URLSearchParams(location.search);
const mode = params.get("mode") ?? "colour";

/** Load and decode every page the harness was given, in order. */
async function loadPages(count: number): Promise<HTMLImageElement[]> {
  const images = await Promise.all(
    Array.from({ length: count }, (_, i) => {
      const image = new Image();
      image.src = `/page-${i}.webp`;
      // Decoded before anything measures or uploads it. `naturalWidth` is 0 until
      // then, and a texture uploaded from an undecoded image is a black page.
      return image.decode().then(() => image);
    }),
  );
  return images;
}

/* — colour mode ————————————————————————————————————————————— */

async function colourMode(): Promise<void> {
  const image = document.getElementById("dom") as HTMLImageElement;
  const canvas = document.getElementById("gl") as HTMLCanvasElement;

  await image.decode();
  const width = image.naturalWidth;
  const height = image.naturalHeight;

  /*
   * 1:1, at DPR 1, both ways.
   *
   * The point is to compare colour pipelines, so every resampler has to come out of
   * the picture first: the image is drawn at its intrinsic size, so the DOM scales
   * nothing, and the backing store matches the CSS box, so the mesh scales nothing
   * either. Whatever difference is left is the sRGB round trip and nothing else,
   * which is the one thing this is meant to measure.
   */
  for (const element of [image, canvas]) {
    element.style.width = `${width}px`;
    element.style.height = `${height}px`;
  }

  const renderer = CurlRenderer.create({ canvas, size: { w: width, h: height } });
  if (!renderer) {
    window.curlProbe = { ok: false, reason: "no webgl2 context", width, height };
    return;
  }

  renderer.resize(width, height, 1);
  // From the already-decoded element, never a second fetch — the same rule §6.5 puts
  // on the real upload path.
  renderer.textures.upload(0, image);
  renderer.setFaces({
    baseLeft: -1,
    baseRight: 0,
    leafFront: -1,
    leafBack: -1,
    gutter: false,
    spread: false,
    hard: false,
  });
  // At rest: the frame the DOM page is standing in for, and the frame §7 requires to
  // be pixel-identical to it.
  renderer.draw(null);

  window.curlShow = (which) => {
    image.style.visibility = which === "dom" ? "visible" : "hidden";
    canvas.style.visibility = which === "gl" ? "visible" : "hidden";
  };
  window.curlShow("dom");

  window.curlProbe = { ok: true, width, height, state: renderer.debugState() };
}

/* — alias mode —————————————————————————————————————————————— */

/**
 * One flat page drawn at a chosen minification, so its filtering can be judged.
 *
 * The question this answers is the one `colour` mode deliberately excludes. There, everything is
 * 1:1 so that no resampler is in the picture and the only variable left is the transfer function.
 * Here the resampler *is* the variable: the page is drawn smaller than its raster, which is what
 * every reader actually sees — a 1600px page on about 636 device pixels at a fitted 1360×900.
 *
 * Flat, and at rest, because that is the one geometry with a knowable right answer. `p = 0` means
 * the page should look exactly like the source raster resampled to the drawn size, and a good
 * resampler run offline gives that reference to compare against. Under a curl there is no such
 * reference — the correct image depends on the deformation, which is the thing being tested.
 */
async function aliasMode(): Promise<void> {
  const image = document.getElementById("dom") as HTMLImageElement;
  const canvas = document.getElementById("gl") as HTMLCanvasElement;
  await image.decode();

  // The page occupies `raster / minify` device pixels. DPR stays 1 so the browser's own compositor
  // scaling never enters — the only minification is the texture's.
  const minify = Number(params.get("minify") ?? 2);
  const w = Math.max(1, Math.round(image.naturalWidth / minify));
  const h = Math.max(1, Math.round(image.naturalHeight / minify));
  image.style.display = "none";
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;

  const renderer = CurlRenderer.create({ canvas, size: { w, h } });
  if (!renderer) {
    window.curlProbe = { ok: false, reason: "no webgl2 context", width: w, height: h };
    return;
  }
  renderer.resize(w, h, 1);
  renderer.textures.upload(0, image);
  renderer.setFaces({
    baseLeft: -1,
    baseRight: 0,
    leafFront: -1,
    leafBack: -1,
    gutter: false,
    spread: false,
    hard: false,
  });
  renderer.draw(null);

  /*
   * `mips=0` leaves the texture bilinear, which is what ships; `mips=2` builds the driver's chain.
   *
   * There used to be a `mips=1` here that ran a hand-built linear-light chain through the shipped
   * upload path. It was removed with the chain itself — `textures.ts` records why, and
   * `patches/linear-mip-chain.patch` has both halves if the case for it ever returns.
   */
  let mips = "off";
  if (params.get("mips") === "2") {
    /*
     * The driver's own chain, against no chain at all.
     *
     * This is the control the first investigation lacked. Measured against no chain at all, a mip
     * chain is being asked two questions at once: is it built correctly, and is trilinear the right
     * trade at this minification? Those have different answers and the second one swamps the first.
     * Against `generateMipmap`, under identical sampling, only the arithmetic differs — so this
     * column is the one that says whether building the levels in linear light did anything.
     *
     * No new API on the shipped cache to do it: `getContext` hands back the context the renderer is
     * already using, and the texture is public.
     */
    const gl = canvas.getContext("webgl2");
    const texture = renderer.textures.get(0);
    if (!gl || !texture) {
      mips = "no context";
    } else {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      // `TEXTURE_MAX_LEVEL` first, and this order is not cosmetic: `generateMipmap` fills levels
      // base+1 through `min(MAX_LEVEL, log2(max(w, h)))`, so raising the cap after generating
      // leaves the levels missing — which samples as a solid black page and scores about 193 RMS.
      // It did, when `upload` still pinned the cap to 0 for the hand-built chain. `upload` no
      // longer touches it, so this is now defensive rather than a counter to anything.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 1000);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.bindTexture(gl.TEXTURE_2D, null);
      mips = "driver levels";
    }
  }

  // Redraw only when a texture parameter actually moved. Keyed off the URL it read backwards:
  // the default case redrew having changed nothing, and a request that did change something and
  // asked for no chain did not redraw at all.
  if (mips !== "off") renderer.draw(null);

  window.curlProbe = {
    ok: true,
    width: w,
    height: h,
    state: { minify, mips, ...renderer.debugState() },
  };
}

/* — book mode ——————————————————————————————————————————————— */

/**
 * Four pages, laid out the way `#layout` lays them out.
 *
 * Leaf `k` shows `2k−1` on the left and `2k` on the right. Turning forward lifts the
 * right-hand sheet: its recto is `2k`, its verso `2k+1` becomes the next left page,
 * and `2k+2` is revealed on the right. The harness is handed those four in that
 * order, so index 0 is the stationary left page and the rest follow.
 */
const FORWARD: CurlFaces = {
  baseLeft: 0,
  baseRight: 3,
  leafFront: 1,
  leafBack: 2,
  gutter: true,
  spread: true,
  hard: false,
};

/** Backward turns lift the left-hand sheet instead, and reveal on the left. */
const BACKWARD: CurlFaces = {
  baseLeft: 3,
  baseRight: 0,
  leafFront: 1,
  leafBack: 2,
  gutter: true,
  spread: true,
  hard: false,
};

async function bookMode(): Promise<void> {
  const canvas = document.getElementById("gl") as HTMLCanvasElement;
  const images = await loadPages(4);

  /*
   * Page size in design units.
   *
   * Either given outright, or the raster's own shape scaled down so a spread fits a
   * sane viewport. `pageW`/`pageH` exist for `curl-mirror.mjs`, which predicts screen
   * positions in Node and needs the design units on both sides to be the same numbers
   * — a rounded scale factor would put a fraction of a pixel between the prediction
   * and the pixel it is checking, on every point.
   */
  const scale = Number(params.get("scale") ?? 0.35);
  const page: PageSize = {
    w: Number(params.get("pageW")) || Math.round(images[0].naturalWidth * scale),
    h: Number(params.get("pageH")) || Math.round(images[0].naturalHeight * scale),
  };
  const frame = { w: page.w * 2, h: page.h };

  canvas.style.width = `${frame.w}px`;
  canvas.style.height = `${frame.h}px`;

  const renderer = CurlRenderer.create({ canvas, size: page });
  if (!renderer) {
    window.curlProbe = { ok: false, reason: "no webgl2 context", width: frame.w, height: frame.h };
    return;
  }
  renderer.resize(frame.w, frame.h, Number(params.get("dpr") ?? 1));
  images.forEach((image, i) => renderer.textures.upload(i, image));

  /** Build the turn the controller would emit for a corner at `(px, py)`. */
  const turnFor = (px: number, py: number, dir: Direction, cornerY: number): TurnState => {
    // Bound first, exactly as the controller does at controller.ts:383 — a sheet that
    // tears off its binding looks broken in 3D for the same reasons it does in 2D.
    const bound = bind({ x: px, y: py }, cornerY, dir, page);
    return {
      dir,
      cornerY,
      px: bound.x,
      py: bound.y,
      p: progressFrom(bound.x, dir, page),
      dragging: true,
      // Never a peel. A peel is a corner lifted under the cursor, emitted as a turn at
      // about 4% — and the note on `TurnState.peel` records two bugs that came from
      // conflating the two. This harness only ever asks for real turns.
      peel: false,
    };
  };

  let last: TurnState | null = null;
  const paint = (turn: TurnState | null) => {
    last = turn;
    renderer.setFaces(turn && turn.dir < 0 ? BACKWARD : FORWARD);
    renderer.draw(turn);
  };

  /*
   * Hold the fold at an exact progress.
   *
   * The corner position for a progress comes from `cornerX`/`arcY`, which is how
   * programmatic turns are synthesised everywhere else in the viewer — buttons, keys
   * and the visual suite all run through the same path, so there is no second
   * geometry to keep in sync.
   */
  // Harness-only: swap the shader's output for a diagnostic one. See setDebug.
  window.curlDebug = (level) => {
    renderer.setDebug(level);
    if (last) paint(last);
    else paint(null);
  };

  // Harness-only: the destination spread of a forward turn, at rest — what the commit swaps in.
  (window as unknown as { curlLanded: () => void }).curlLanded = () => {
    renderer.setFaces({ ...FORWARD, baseLeft: FORWARD.leafBack, baseRight: FORWARD.baseRight, leafFront: -1, leafBack: -1 });
    renderer.draw(null);
  };

  // Harness-only: the spread a forward turn starts from, at rest — what the turn's first frame replaces.
  (window as unknown as { curlStart: () => void }).curlStart = () => {
    renderer.setFaces({ ...FORWARD, baseRight: FORWARD.leafFront, leafFront: -1, leafBack: -1 });
    renderer.draw(null);
  };

  // Harness-only: the renderer's warm-up, then the resting frame. See CurlRenderer.warm.
  (window as unknown as { curlWarm: () => void }).curlWarm = () => {
    renderer.warm(FORWARD);
    paint(null);
  };

  window.curlAt = (p, dir) => {
    const cornerY = page.h;
    const turn = turnFor(cornerX(p, dir, page), arcY(p, cornerY), dir, cornerY);
    paint(turn);
    return { asked: p, ...renderer.debugState() };
  };

  /* Dragging, so the silhouette can be judged by moving it rather than by stills. */
  let dragging: { dir: Direction; cornerY: number } | null = null;
  const local = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * frame.w,
      y: ((event.clientY - rect.top) / rect.height) * frame.h,
    };
  };

  canvas.style.pointerEvents = "auto";
  canvas.addEventListener("pointerdown", (event) => {
    const at = local(event);
    // Nearest corner wins, the way the controller picks one.
    const dir: Direction = at.x > frame.w / 2 ? 1 : -1;
    dragging = { dir, cornerY: at.y > frame.h / 2 ? page.h : 0 };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const at = local(event);
    // The leaf's own coordinates: a forward turn's sheet sits on the right half, so
    // its page-local x is the frame x less one page.
    const px = dragging.dir > 0 ? at.x - page.w : at.x;
    paint(turnFor(px, at.y, dragging.dir, dragging.cornerY));
  });
  const release = () => {
    dragging = null;
    paint(null);
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);

  paint(null);

  window.curlProbe = {
    ok: true,
    width: frame.w,
    height: frame.h,
    page,
    state: { ...renderer.debugState(), peakRadius: radius(0.5, page), last },
  };
}

const run = mode === "book" ? bookMode : mode === "alias" ? aliasMode : colourMode;
run().catch((error) => {
  window.curlProbe = {
    ok: false,
    reason: String(error?.stack ?? error?.message ?? error),
    width: 0,
    height: 0,
  };
});
