import type { Crease, Direction, PageSize, TurnState } from "@flipbook/fold";
import { arcY, cornerX, crease, originFor, spineFor } from "@flipbook/fold";
import { leafCover, type LeafCover } from "./cover.js";
import { buildMesh, MESH_COLS, type Mesh } from "./mesh.js";
import { TextureCache } from "./textures.js";
import { LEAF_VERT } from "./shaders/leaf.vert.js";
import { LEAF_FRAG } from "./shaders/leaf.frag.js";
import { SHADOW_VERT } from "./shaders/shadow.vert.js";
import { SHADOW_FRAG } from "./shaders/shadow.frag.js";
import { BLUR_FRAG, BLUR_VERT } from "./shaders/blur.frag.js";
import { aoWidth, toLinear } from "./light.js";
import {
  createShadowTargets,
  destroyShadowTargets,
  lightMatrix,
  maxGap,
  reshapeShadowTargets,
  SHADOW_BLUR_TEXELS,
  SHADOW_MAP_SIZE,
  softSize,
  type ShadowTargets,
} from "./shadow.js";
import { CAMERA_Z, compensate, depthRange, radius } from "./wrap.js";

/**
 * The WebGL2 page-curl renderer.
 *
 * It owns exactly one thing: given a `TurnState`, some page textures and a page size,
 * draw the book. It does not know about gestures — `@flipbook/fold`'s controller
 * already turns every pointer, wheel, key and queued riffle into that one struct, and
 * this consumes it unchanged. It does not know about the DOM beyond the canvas it was
 * handed.
 *
 * `create()` returns null rather than throwing when there is no WebGL2 to be had. What that costs
 * has changed and this note used to describe the old bargain: there was a flat `clip-path` renderer
 * alongside, so a machine without WebGL2 turned pages exactly as before and nobody needed telling.
 * That renderer is gone — `book.ts` records the deletion — so null now means *no fold at all*: the
 * page images sit there and a turn is a swap. Which is why `warnNoContext` below exists and says so
 * in the console. The reader is not shown an error; the person maintaining the site gets a reason.
 */

export interface CurlOptions {
  canvas: HTMLCanvasElement;
  /** Page size in design units — `book.ts`'s `#size`. */
  size: PageSize;
  /** Fallback paper colour as sRGB bytes, for a face whose texture is not resident. */
  paper?: readonly [number, number, number];
  /** `manifest.theme.pageShadow`. False skips the shadow passes outright (§5). */
  pageShadow?: boolean;
}

/**
 * Which page is on which surface, this frame.
 *
 * Four indices and a side, resolved by `book.ts#syncStructure`, which already does
 * exactly this work for the DOM slots. `-1` means nothing is there — a cover with no
 * facing page, or the back of the last leaf.
 */
export interface CurlFaces {
  baseLeft: number;
  baseRight: number;
  /** The face of the turning leaf the reader is looking at as the turn begins. */
  leafFront: number;
  /** Its reverse, revealed as it goes over. */
  leafBack: number;
  /**
   * Do the two halves of the frame face each other, so the valley between them is real?
   *
   * False for a single-page frame, and false for a spread holding only one page — the cover, and
   * the back page of every book. On those the inner edge faces the desk, and a valley painted
   * against the desk is a dark stripe down the middle of the book rather than a gutter.
   *
   * Decided by `book.ts`, which is the only place that knows the page count. It cannot be worked
   * out from `baseLeft`/`baseRight` here: absence arrives as an index that is *out of range*, not
   * as -1 — `#layout` passes `spreadAt` through unclamped, so the last leaf of a 20-page book asks
   * for page 20 — and a `>= 0` test on that reads a missing page as a present one. That is exactly
   * the mistake the first version of this fix made, and it changed nothing because of it.
   *
   * This replaces a `spine: "left" | "right" | "none"` field whose comment claimed it existed "so
   * gutter shading darkens the right way" and which nothing ever read; the sides were hardcoded at
   * the call site instead. The state was dead and the gutter was wrong, and those were one fact.
   */
  gutter: boolean;
  /** True when the frame is two pages wide. */
  spread: boolean;
  /**
   * Is the turning leaf a hard cover, hinging about the spine rather than curling?
   *
   * Decided by `book.ts` for the same reason `gutter` is: it is the only place that knows
   * the page count, and therefore which leaves are the outer boards. A board is not a
   * stiffer curl — see `hinge()` in `wrap.ts` for why no radius produces a board's
   * silhouette — so this selects a different deformation rather than scaling this one.
   */
  hard: boolean;
}

const NO_FACES: CurlFaces = {
  baseLeft: -1,
  baseRight: -1,
  leafFront: -1,
  leafBack: -1,
  gutter: false,
  spread: false,
  hard: false,
};

/**
 * What the renderer last drew.
 *
 * Exists for `scripts/visual.mjs`, which aims at a fold progress and then verifies what
 * it actually got. It used to read the progress back off the reflection matrix the DOM
 * renderer wrote into a style attribute; a mesh writes no matrix, so the renderer
 * states it instead. The suite's rule that a shot it cannot land within tolerance
 * *fails* rather than quietly recording different geometry is the reason those
 * baselines mean anything, and it needs this to keep working.
 */
export interface CurlDebugState {
  /** Turn progress of the last frame drawn, or null if the book was at rest. */
  p: number | null;
  /** The crease that frame folded around, in design units. */
  crease: Crease | null;
  /** The curl radius that frame used. 0 at either end of a turn. */
  radius: number;
  faces: CurlFaces;
  /** Frames drawn since construction, so a caller can tell a stale read. */
  frames: number;
  /** Whether the cast-shadow passes ran for that frame. */
  shadow: boolean;
  /**
   * True when the last frame could not draw every face it was asked for.
   *
   * The caller repaints when a texture lands, and this is how a harness knows a repaint was owed.
   * Without it the first frames of a session draw before the uploads finish and, because the drawing
   * buffer is preserved, that incomplete frame is what stays on screen — indefinitely, since nothing
   * redraws a book at rest.
   */
  incomplete: boolean;
  /**
   * Page indices with a texture in GPU memory, oldest first.
   *
   * Reported so a harness can tell a curl drawn from real pages from one drawn on flat paper.
   * Those look very different and fail in the same silence: a face whose texture is not
   * resident renders as `--fb-paper`, by design, because a `texImage2D` on the opening frame
   * of a turn is a stall and a one-turn degradation is not. That degradation stops being
   * acceptable when it is *every* turn, so something has to be able to see it.
   */
  resident: number[];
}

/**
 * Every uniform the leaf program takes.
 *
 * Exported so `shaders.test.ts` can check the shaders actually declare them.
 * `getUniformLocation` answers null for a name that is not there and `uniform*` against
 * null is a silent no-op, so a renamed uniform does not fail — it draws a page with no
 * page size, which is an empty canvas and not one error between here and the screen.
 */
export const LEAF_UNIFORM_NAMES = [
  "uPage",
  "uOrigin",
  "uFrame",
  "uCentre",
  "uCameraZ",
  "uDepthRange",
  "uCrease",
  "uRadius",
  "uWrap",
  "uHard",
  "uHinge",
  "uFace",
  "uBack",
  "uPaper",
  "uHasFace",
  "uHasBack",
  "uAoWidth",
  "uGutter",
  "uLeafGutter",
  "uHasShadow",
  "uShadow",
  "uDeskOnly",
  "uSpine",
  "uDebug",
] as const;

const SHADOW_UNIFORM_NAMES = [
  "uPage",
  "uOrigin",
  "uCrease",
  "uRadius",
  "uLight",
  "uHard",
  "uHinge",
] as const;

const BLUR_UNIFORM_NAMES = [
  "uMode",
  "uDepth",
  "uLight",
  "uFrame",
  "uDepthTexel",
  "uBias",
  "uDepthSpan",
  "uMaxGap",
  "uSource",
  "uStep",
  "uRadius",
] as const;

/** The viewer's `--fb-paper`, for a face with no texture yet. */
const DEFAULT_PAPER: readonly [number, number, number] = [246, 243, 236];

/**
 * Say so, once, when there is no context to be had.
 *
 * A fact about the machine rather than a defect, so a warning and not an error — but it is said,
 * because with one painter it is the difference between a book that curls and one that does not,
 * and because §8's rule is that a silent absence is not an acceptable outcome. The reader still
 * gets their pages; see the fallback note in the README.
 */
function warnNoContext(detail: string): void {
  console.warn(`[flipbook] no WebGL2 on this browser, so pages will not curl: ${detail}`);
}

export class CurlRenderer {
  readonly #gl: WebGL2RenderingContext;
  readonly #canvas: HTMLCanvasElement;
  readonly #size: PageSize;
  readonly #paper: Float32Array;
  readonly #pageShadow: boolean;

  readonly #mesh: Mesh;
  readonly #vao: WebGLVertexArrayObject;
  readonly #grid: WebGLBuffer;
  readonly #index: WebGLBuffer;
  readonly #quadVao: WebGLVertexArrayObject;
  readonly #quad: WebGLBuffer;

  readonly #leaf: WebGLProgram;
  readonly #shadow: WebGLProgram;
  readonly #blur: WebGLProgram;
  readonly #uniform: Record<string, WebGLUniformLocation | null> = {};
  readonly #shadowUniform: Record<string, WebGLUniformLocation | null> = {};
  readonly #blurUniform: Record<string, WebGLUniformLocation | null> = {};

  readonly #targets: ShadowTargets | null;
  /** Set once if a reshape is ever refused, which retires the cast shadow for the session. */
  #softDead = false;
  #light: { matrix: Float32Array; bias: number; span: number } | null = null;
  #lightFrameW = 0;

  readonly textures: TextureCache;

  #faces: CurlFaces = NO_FACES;
  #lost = false;
  #frames = 0;
  #lastP: number | null = null;
  #lastCrease: Crease | null = null;
  #lastRadius = 0;
  #lastShadow = false;
  /** The cast shadow's strength this frame, 0–1 — see `barrelResolved` and uHasShadow. */
  #shadowFade = 0;
  /** The last drawn turn's direction and whether its leaf was a board — for `cover()`. */
  #lastDir: Direction = 1;
  #lastHard = false;
  /** Did the last frame leave a face undrawn for want of a texture? */
  #skipped = false;
  #debug = 0;
  #detachLost: (() => void) | null = null;

  /**
   * Try to build a renderer.
   *
   * Null on no WebGL2, on a context the driver declines to give, and on a shader that
   * will not compile. Never throws: a viewer that cannot curl still has to open the
   * book.
   */
  static create(options: CurlOptions): CurlRenderer | null {
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = options.canvas.getContext("webgl2", {
        /*
         * Fixed by §7, and each one is load-bearing.
         *
         * `alpha` + `premultipliedAlpha` so the canvas composites over the paper stack
         * and the background rather than replacing them, and so the fragment shader's
         * premultiply is what the compositor expects. `antialias` because a curled
         * silhouette is a long diagonal edge against the page beneath it and aliasing
         * on it is the first thing anyone sees. `depth` because a sheet folded over
         * itself has to sort against itself.
         */
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        depth: true,
        /*
         * Preserved, and it has to be.
         *
         * WebGL clears the drawing buffer once it has been presented unless asked not to, so a
         * canvas that is not redrawn every frame is entitled to go blank — and this canvas holds a
         * resting spread indefinitely with nothing redrawing it. The alternative is a
         * `requestAnimationFrame` loop at 60fps redrawing a page that has not changed. One copy
         * beats a frame that does nothing, and beats a book that clears itself.
         */
        preserveDrawingBuffer: true,
      }) as WebGL2RenderingContext | null;
    } catch (error) {
      warnNoContext(String(error));
      return null;
    }
    // `getContext` answers null rather than throwing on most engines that simply do not have
    // WebGL2, so this is the *common* no-WebGL2 path and it used to be completely silent. That was
    // survivable while the 2D fold was still there to take over; with one painter, silence here is
    // a book that does not curl and nothing anywhere saying why.
    if (!gl) {
      warnNoContext("getContext('webgl2') returned null");
      return null;
    }

    try {
      return new CurlRenderer(gl, options);
    } catch (error) {
      /*
       * Silent for the reader, loud for whoever has to fix it.
       *
       * The fallback below this is deliberately invisible: a book on a machine without WebGL2
       * folds exactly as it did before and nobody is told. That is right for a reader and it is
       * the most dangerous property this file has, because a shader is a template string with no
       * compiler behind it — a stray backtick in a comment truncates the source, `create()`
       * returns null, and the curl ceases to exist for *everyone* while every other suite in the
       * repo keeps passing. It happened three times while this package was written.
       *
       * So the compile log is never swallowed. `console.error` rather than `warn`: this is not a
       * degradation anyone chose, and it is the only signal that the effect is gone.
       */
      console.error(
        "[flipbook] the 3D page curl could not start; pages will be shown without it.\n" +
          String(error instanceof Error ? (error.stack ?? error.message) : error),
      );
      return null;
    }
  }

  private constructor(gl: WebGL2RenderingContext, options: CurlOptions) {
    this.#gl = gl;
    this.#canvas = options.canvas;
    this.#size = options.size;
    this.#pageShadow = options.pageShadow !== false;

    const paper = options.paper ?? DEFAULT_PAPER;
    this.#paper = new Float32Array([
      toLinear(paper[0]),
      toLinear(paper[1]),
      toLinear(paper[2]),
    ]);

    this.#leaf = compile(gl, LEAF_VERT, LEAF_FRAG);
    this.#shadow = compile(gl, SHADOW_VERT, SHADOW_FRAG);
    this.#blur = compile(gl, BLUR_VERT, BLUR_FRAG);

    this.#mesh = buildMesh();
    const vao = gl.createVertexArray();
    const grid = gl.createBuffer();
    const index = gl.createBuffer();
    const quadVao = gl.createVertexArray();
    const quad = gl.createBuffer();
    if (!vao || !grid || !index || !quadVao || !quad) throw new Error("curl: no buffers");
    this.#vao = vao;
    this.#grid = grid;
    this.#index = index;
    this.#quadVao = quadVao;
    this.#quad = quad;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, grid);
    gl.bufferData(gl.ARRAY_BUFFER, this.#mesh.grid, gl.STATIC_DRAW);
    // Both programs declare `aGrid` first, so location 0 serves each. Asserted rather
    // than assumed, below.
    for (const program of [this.#leaf, this.#shadow]) {
      const at = gl.getAttribLocation(program, "aGrid");
      if (at !== 0) throw new Error("curl: aGrid is not at location 0");
    }
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.#mesh.index, gl.STATIC_DRAW);

    gl.bindVertexArray(quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const quadAt = gl.getAttribLocation(this.#blur, "aQuad");
    // Asserted for the same reason `aGrid` is, and it was missing here: a `-1` from a renamed or
    // optimised-out attribute makes `enableVertexAttribArray` a no-op and draws a degenerate quad,
    // so the shadow silently disappears instead of failing.
    if (quadAt !== 0) throw new Error("curl: aQuad is not at location 0");
    gl.enableVertexAttribArray(quadAt);
    gl.vertexAttribPointer(quadAt, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    for (const name of LEAF_UNIFORM_NAMES) {
      this.#uniform[name] = gl.getUniformLocation(this.#leaf, name);
    }
    for (const name of SHADOW_UNIFORM_NAMES) {
      this.#shadowUniform[name] = gl.getUniformLocation(this.#shadow, name);
    }
    for (const name of BLUR_UNIFORM_NAMES) {
      this.#blurUniform[name] = gl.getUniformLocation(this.#blur, name);
    }

    this.textures = new TextureCache({ gl });
    // Null is survivable: a curl with no cast shadow still reads far better than a flat
    // fold, so a driver that will not give three framebuffers loses the shadow rather
    // than the whole effect.
    //
    // Allocated for a spread, which is the shape almost every frame has and the shape `draw` will
    // ask for first on any book past its cover. A frame that turns out to be one page wide reshapes
    // once, on its first draw, and never again.
    this.#targets = this.#pageShadow
      ? createShadowTargets(gl, softSize({ w: this.#size.w * 2, h: this.#size.h }))
      : null;

    /*
     * A lost context is not recovered mid-turn.
     *
     * Restoring means recompiling programs and re-uploading every texture, and the
     * moment it happens is the moment the reader is dragging. So the renderer marks
     * itself dead, the caller notices and switches to the flat fold for the rest of the
     * session, and the turn in flight finishes in the fallback rather than stopping
     * halfway.
     */
    /*
     * No `preventDefault()`, and that is the whole point rather than an omission.
     *
     * `preventDefault()` on `webglcontextlost` is the signal that the application *wants* the
     * context back — it is what makes the browser rebuild one and fire `webglcontextrestored`.
     * This renderer does the opposite: it marks itself dead, is dropped by `book.ts`, and never
     * listens for a restore. Calling it therefore asked the driver to do the expensive work of
     * recreating a context for an object that had already been destroyed, which is the behaviour
     * the paragraph above describes *not* wanting.
     */
    const onLost = () => {
      this.#lost = true;
    };
    options.canvas.addEventListener("webglcontextlost", onLost);
    this.#detachLost = () =>
      options.canvas.removeEventListener("webglcontextlost", onLost);
  }

  /** Whether the last frame left a face undrawn for want of a texture. */
  get incomplete(): boolean {
    return this.#skipped;
  }

  /** True once the context has gone. The caller should fall back and not come back. */
  get lost(): boolean {
    return this.#lost || this.#gl.isContextLost();
  }

  /** Whether the shadow passes can run at all. Set once, from the manifest theme. */
  get pageShadow(): boolean {
    return this.#pageShadow && this.#targets !== null;
  }

  /**
   * Match the backing store to the frame.
   *
   * Called from the viewer's existing layout pass and **never per frame** — resizing a
   * canvas reallocates its buffers, and doing that during a drag is a dropped frame
   * every time the window is a pixel different.
   */
  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    // Capped at 2. Beyond that the extra samples are invisible on the paper and very
    // visible in the fill rate.
    const ratio = Math.min(Math.max(dpr, 1), 2);
    const width = Math.max(1, Math.round(cssWidth * ratio));
    const height = Math.max(1, Math.round(cssHeight * ratio));
    if (this.#canvas.width === width && this.#canvas.height === height) return;
    this.#canvas.width = width;
    this.#canvas.height = height;
  }

  setFaces(faces: CurlFaces): void {
    this.#faces = faces;
  }

  /**
   * Swap the fragment shader's output for a diagnostic one. Harness use only.
   *
   * 1 draws the page unshaded, 2 draws the surface normal. `scripts/curl-mirror.mjs`
   * needs both to check the GLSL deformation against `wrap.ts`: shading multiplies the
   * colour channel it reads coordinates out of, and the normal has no effect on the
   * shipped output at all — which left a sign flip in the GLSL invisible to every other
   * check in the suite.
   *
   * Nothing in `book.ts` calls this.
   */
  setDebug(mode: 0 | 1 | 2): void {
    this.#debug = mode;
  }

  /**
   * Draw one frame.
   *
   * `turn` is the controller's state, or null at rest.
   *
   * Order matters and is the whole of the compositing story: the two base pages go
   * down flat, then the turning leaf over them. The leaf's mesh covers its entire page,
   * flat where the sheet still lies flat and curled past the crease, so it needs no
   * clip path — the triangles that moved simply are not there any more, and what shows
   * through the gap is the page underneath, which is already drawn.
   */
  draw(turn: TurnState | null): void {
    if (this.lost) return;
    const gl = this.#gl;
    const { w, h } = this.#size;
    const frameW = this.#faces.spread ? w * 2 : w;

    this.#frames++;
    this.#skipped = false;
    this.#lastP = turn ? turn.p : null;
    this.#lastRadius = turn ? radius(turn.p, this.#size) : 0;
    /*
     * The crease, slid toward the spine by what the curl costs the corner. See `compensate`.
     *
     * `#lastCrease` holds the *compensated* line — the one actually drawn — because that is what
     * `debugState()` reports and what `curl-mirror.mjs` predicts positions from. Reporting the
     * uncompensated one would make the mirror check disagree with the shader about every point on
     * the flap, and it would be the check that was wrong.
     */
    this.#lastCrease = turn
      ? compensate(
          crease(originFor(turn.dir, turn.cornerY, this.#size), { x: turn.px, y: turn.py }),
          this.#lastRadius,
          this.#size,
          spineFor(turn.dir, this.#size),
        )
      : null;

    // Which half the turning sheet occupies. A forward turn lifts the right-hand page,
    // a backward turn the left — the same rule `#syncStructure` applies to the flap
    // slot's translate.
    //
    // Passed to `#drawLeaf` rather than parked on the instance. It only ever carries a value
    // between here and that call inside one `draw()`, which is a local dressed as state — and it
    // sat beside `leafX`, computed on the next line from the same `turn` and already a parameter.
    const leafForward = (turn?.dir ?? 1) > 0;
    const leafX = this.#faces.spread && turn && turn.dir > 0 ? w : 0;

    if (frameW !== this.#lightFrameW) {
      this.#light = lightMatrix({ w: frameW, h }, this.#size);
      this.#lightFrameW = frameW;
      // And the visibility map's shape, so its texels stay square in design units — see
      // `softSize`. Same trigger, because it is the same fact about the frame.
      if (this.#targets && !reshapeShadowTargets(gl, this.#targets, softSize({ w: frameW, h }))) {
        console.warn("[flipbook] the cast shadow's target could not be reshaped; dropping it");
        this.#softDead = true;
      }
    }

    /*
     * The hinge, for a hard cover: where the spine is, and how far the board has swung.
     *
     * Assembled here beside the crease and the radius because it is the third fact about
     * the same turn, and handed down as an argument to both the caster and the leaf. `phi`
     * is simply `π · p` — a board has no arc length to conserve, so progress maps straight
     * onto angle with nothing in between.
     */
    const hinge: readonly [number, number] | null =
      turn && this.#faces.hard
        ? [spineFor(turn.dir, this.#size), Math.PI * turn.p]
        : null;
    this.#lastDir = turn?.dir ?? 1;
    this.#lastHard = hinge !== null;

    /*
     * Only worth the five passes when there is something lifted to cast one.
     *
     * `radius > 0` was the whole test, and it excluded exactly the case that throws the
     * biggest shadow in the book: a hard cover has no radius at any progress, so an
     * opening board would have swung up over the page casting nothing at all.
     */
    this.#lastShadow =
      this.pageShadow &&
      !this.#softDead &&
      turn !== null &&
      (this.#lastRadius > 0 || hinge !== null) &&
      this.#lastCrease !== null;
    if (this.#lastShadow) this.#castShadow(leafX, frameW, h, hinge);
    this.#shadowFade = this.#lastShadow ? (hinge ? 1 : barrelResolved(this.#lastRadius, this.#size)) : 0;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.#canvas.width, this.#canvas.height);
    gl.clearColor(0, 0, 0, 0);
    // Cleared to the far plane so the first thing drawn at any pixel wins on depth.
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    /*
     * A real depth test, on the sheet's height above the page.
     *
     * The first version of this reasoned itself out of one: every vertex leaves the
     * shader at the same depth, so there is nothing to sort, so painter's order will do.
     * The premise was the bug. A curled sheet folds back over itself, so a single draw
     * call covers the same pixel two or three times over, and with no depth the winner
     * is whichever triangle came later in the index buffer — which tore the fold into a
     * comb of alternating teeth along the doubled-back edge, plainly visible in the
     * first silhouette shots.
     *
     * LEQUAL, not LESS: the leaf's own flat region sits at exactly the height of the
     * base page beneath it, and under LESS it would lose to it and the turning sheet
     * would be transparent wherever it had not yet folded.
     */
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    // Both faces of the leaf are drawn — that is the point of a two-sided sheet — so
    // there is nothing to cull.
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    // Premultiplied source, matching the fragment shader and the context.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.#leaf);
    gl.bindVertexArray(this.#vao);
    gl.uniform2f(this.#uniform.uPage, w, h);
    gl.uniform2f(this.#uniform.uFrame, frameW, h);
    gl.uniform2f(this.#uniform.uCentre, frameW / 2, h / 2);
    gl.uniform1f(this.#uniform.uCameraZ, CAMERA_Z);
    gl.uniform1f(this.#uniform.uDepthRange, depthRange(this.#size));
    gl.uniform1f(this.#uniform.uAoWidth, aoWidth(this.#size));
    gl.uniform3fv(this.#uniform.uPaper, this.#paper);
    gl.uniform1i(this.#uniform.uFace, 0);
    gl.uniform1i(this.#uniform.uBack, 1);
    gl.uniform1i(this.#uniform.uShadow, 2);
    gl.uniform1i(this.#uniform.uDebug, this.#debug);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.#lastShadow ? this.#targets!.soft[0] : null);

    if (this.#faces.spread) {
      /*
       * The gutter needs a page on the other side of it.
       *
       * Both halves used to be drawn with their side named unconditionally, so a spread holding
       * only one real page — the cover, and the back page of every book — still had the valley
       * painted along its inner edge, against the desk. That is `.fb-page::after`'s bug in the
       * other renderer, and the stylesheet and this file are kept in lockstep on purpose (see
       * `light.ts`), so it was the same bug in both places at once. It is what a screen recording
       * showed as a dark line down the middle of the book on the last page.
       *
       * Read off the faces rather than plumbed in from `book.ts#solo`, because the answer is
       * already here and the two agree by construction: mid-turn the revealed page occupies the
       * far half, so both indices are real and the valley is drawn — which is right, there are two
       * pages facing each other at that moment. At rest on a solo leaf one index is -1 and neither
       * page gets a gutter.
       */
      const valley = this.#faces.gutter;
      this.#drawFlat(this.#faces.baseLeft, 0, valley ? "left" : "none");
      this.#drawFlat(this.#faces.baseRight, w, valley ? "right" : "none");
      /*
       * And the desk, where a half has no page at all.
       *
       * Before the leaf, so the sheet paints over its own shadow, and only while one is in
       * flight: at rest a solo spread is laid out as a single centred page and has no bare
       * half to shade.
       */
      if (turn) {
        if (this.#faces.baseLeft < 0) this.#drawDesk(0);
        if (this.#faces.baseRight < 0) this.#drawDesk(w);
      }
    } else {
      this.#drawFlat(
        this.#faces.baseRight >= 0 ? this.#faces.baseRight : this.#faces.baseLeft,
        0,
        "none",
      );
    }

    if (turn && this.#lastCrease) {
      this.#drawLeaf(leafX, this.#lastCrease, this.#lastRadius, leafForward, hinge);
    }

    gl.bindVertexArray(null);
  }

  /* — the shadow, §5 ————————————————————————————————————— */

  #castShadow(
    leafX: number,
    frameW: number,
    h: number,
    hinge: readonly [spineX: number, phi: number] | null,
  ): void {
    const gl = this.#gl;
    const targets = this.#targets!;
    const light = this.#light!;
    const { w } = this.#size;

    /* 1. the leaf, from the light, depth only. */
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.depthFbo);
    gl.viewport(0, 0, SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    // Both faces cast: a sheet is opaque from either side, and culling one would let the
    // light through the half of the barrel that has turned away.
    gl.disable(gl.CULL_FACE);
    gl.clearDepth(1);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.#shadow);
    gl.bindVertexArray(this.#vao);
    gl.uniform2f(this.#shadowUniform.uPage, w, h);
    gl.uniform2f(this.#shadowUniform.uOrigin, leafX, 0);
    gl.uniform3f(
      this.#shadowUniform.uCrease,
      this.#lastCrease!.nx,
      this.#lastCrease!.ny,
      this.#lastCrease!.d,
    );
    gl.uniform1f(this.#shadowUniform.uRadius, this.#lastRadius);
    // The caster takes the same branch as the sheet, or it is the shadow of another page.
    gl.uniform1f(this.#shadowUniform.uHard, hinge ? 1 : 0);
    gl.uniform2f(this.#shadowUniform.uHinge, hinge ? hinge[0] : 0, hinge ? hinge[1] : 0);
    gl.uniformMatrix4fv(this.#shadowUniform.uLight, false, light.matrix);
    gl.drawElements(gl.TRIANGLES, this.#mesh.count, gl.UNSIGNED_SHORT, 0);

    /* 2-4. build the visibility map, then blur it twice. */
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.useProgram(this.#blur);
    gl.bindVertexArray(this.#quadVao);
    gl.viewport(0, 0, targets.softW, targets.softH);
    gl.uniformMatrix4fv(this.#blurUniform.uLight, false, light.matrix);
    gl.uniform2f(this.#blurUniform.uFrame, frameW, h);
    gl.uniform2f(this.#blurUniform.uDepthTexel, 1 / SHADOW_MAP_SIZE, 1 / SHADOW_MAP_SIZE);
    gl.uniform1f(this.#blurUniform.uBias, light.bias);
    gl.uniform1f(this.#blurUniform.uDepthSpan, light.span);
    gl.uniform1f(this.#blurUniform.uMaxGap, maxGap(this.#size));
    gl.uniform1f(this.#blurUniform.uRadius, SHADOW_BLUR_TEXELS);
    gl.uniform1i(this.#blurUniform.uDepth, 0);
    gl.uniform1i(this.#blurUniform.uSource, 0);

    // Build into soft[1], blur horizontally into soft[0], vertically back into soft[1],
    // then one more hop so the main pass always reads soft[0].
    const pass = (
      target: WebGLFramebuffer,
      mode: 0 | 1,
      source: WebGLTexture,
      stepX = 0,
      stepY = 0,
    ) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.uniform1i(this.#blurUniform.uMode, mode);
      gl.uniform2f(this.#blurUniform.uStep, stepX, stepY);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    /*
     * One texel along each axis, and the two are different numbers now.
     *
     * They were both `1 / 512` over a frame that runs 1.4:1 to 2.8:1, so the same tap spacing
     * reached 2.8× further in design units horizontally than vertically — measured on curl-p50 as a
     * 14px softening on a vertical edge against 2px on a horizontal one, which is a shadow with hard
     * corners. The target is now allocated at the frame's aspect (`softSize`), so a texel is square
     * in design units and these two numbers are the same distance apart on the paper even though
     * they are different fractions of the map.
     */
    const stepX = 1 / targets.softW;
    const stepY = 1 / targets.softH;
    pass(targets.softFbo[1], 0, targets.depth);
    pass(targets.softFbo[0], 1, targets.soft[1], stepX, 0);
    pass(targets.softFbo[1], 1, targets.soft[0], 0, stepY);
    // Copy back so `draw` can bind soft[0] unconditionally. A third blur pass would be
    // cheaper than a copy, and this *is* that third pass — a zero-length step, which
    // sums the same texel nine times and is therefore the identity.
    pass(targets.softFbo[0], 1, targets.soft[1], 0, 0);

    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /* — the pages ————————————————————————————————————————— */

  /**
   * A page lying flat, at `offsetX` design units into the frame.
   *
   * **A page with no texture is not drawn at all**, rather than drawn as flat paper. That
   * substitution was survivable while the DOM drew the resting page underneath and the canvas only
   * appeared mid-turn; with one painter it *is* the picture, and the result was a spread of blank
   * cream with a gutter down the middle — reported twice, and reproduced here the moment the DOM
   * page stopped covering for it. Better to draw nothing than to state confidently that a page is
   * empty.
   *
   * "Draw nothing" used to read "leave the previous frame standing", which was never true and would
   * have misled the next change: `draw()` clears the whole buffer before any page is drawn, so a
   * skipped page is a transparent hole through to the stage, not a stale page. What actually rescues
   * it is the pair below — `#skipped` raises `incomplete`, and `book.ts#warmTextures` repaints once
   * the upload lands. Making the comment true instead would mean scissoring the clear to the pages
   * that will be drawn, which is a real change and not one anything currently needs.
   */
  #drawFlat(index: number, offsetX: number, side: "left" | "right" | "none"): void {
    if (index < 0) return;
    const gl = this.#gl;
    const texture = this.textures.get(index);
    if (!texture) {
      this.#skipped = true;
      return;
    }

    this.#bindFace(0, texture);
    // Bound to both units so the sampler the branch does not take still references a
    // complete texture. A flat page never takes it — the mesh is wound so a flat sheet
    // faces front — but leaving a unit unbound while a sampler names it is undefined
    // behaviour rather than a guaranteed no-op.
    this.#bindFace(1, texture);
    // 1, not `texture ? 1 : 0` — the null case returned above. The ternary read as though a flat
    // page might have no texture, which is the one thing this function refuses to draw.
    gl.uniform1f(this.#uniform.uHasFace, 1);
    gl.uniform1f(this.#uniform.uHasBack, 1);
    gl.uniform1f(this.#uniform.uWrap, 0);
    gl.uniform1f(this.#uniform.uRadius, 0);
    // A base page lies on the desk whatever the leaf above it is made of.
    gl.uniform1f(this.#uniform.uHard, 0);
    gl.uniform1f(this.#uniform.uSpine, 0);
    gl.uniform1f(this.#uniform.uHasShadow, this.#shadowFade);
    gl.uniform1f(this.#uniform.uDeskOnly, 0);
    /*
     * The gutter, in the shader, because nothing else draws one any more.
     *
     * It reproduces `.fb-page::after`'s three stops exactly — see `light.ts`. That rule used to be
     * the resting-state gutter and the canvas only had to avoid doubling it; now the canvas is the
     * only thing painting a page, so these are the numbers.
     */
    gl.uniform1f(
      this.#uniform.uGutter,
      side !== "none" ? (side === "right" ? 1 : -1) : 0,
    );
    gl.uniform2f(this.#uniform.uOrigin, offsetX, 0);
    gl.drawElements(gl.TRIANGLES, this.#mesh.count, gl.UNSIGNED_SHORT, 0);
  }

  /**
   * The desk under a half of the spread that has no page.
   *
   * The cover and the back page are spreads with one side only, and while their leaf is in
   * flight the other half is the surface the book lies on. Three things have been tried
   * there. Drawing it as a page put a blank white slab beside the cover for the whole turn —
   * `book.ts` still carries the note calling it "the white slab that flashes and vanishes",
   * and shrinking the DOM paper is what took that one away. Drawing nothing is what shipped
   * after, and it is *almost* right: the desk is what is really there. But the stage carries
   * a radial highlight and the book a warm glow, so the patch a lifting cover exposes is the
   * brightest part of the desk — measured at 254 against paper's 251 — and a cover that
   * opens onto something brighter than its own pages reads as a blank sheet, which is what
   * it was reported as, twice.
   *
   * So this draws the leaf's cast shadow onto the desk and nothing else: black at the
   * shadow's own strength, transparent everywhere it does not fall. What a lifted cover does
   * to a table.
   *
   * Only while a sheet is actually in flight, and only when the shadow passes ran. At rest
   * there is no caster and nothing to draw, which is what keeps a settled cover identical to
   * the frame the baselines hold.
   */
  #drawDesk(offsetX: number): void {
    if (!this.#lastShadow) return;
    const gl = this.#gl;

    // No texture is sampled, but a sampler naming an unbound unit is undefined behaviour
    // rather than a guaranteed no-op — the same reason `#drawFlat` binds both units.
    const any = this.textures.get(this.#faces.leafFront) ?? this.textures.get(this.#faces.baseRight);
    if (any) {
      this.#bindFace(0, any);
      this.#bindFace(1, any);
    }
    gl.uniform1f(this.#uniform.uHasFace, 0);
    gl.uniform1f(this.#uniform.uHasBack, 0);
    gl.uniform1f(this.#uniform.uWrap, 0);
    gl.uniform1f(this.#uniform.uRadius, 0);
    gl.uniform1f(this.#uniform.uHard, 0);
    gl.uniform1f(this.#uniform.uSpine, 0);
    gl.uniform1f(this.#uniform.uHasShadow, this.#shadowFade);
    gl.uniform1f(this.#uniform.uDeskOnly, 1);
    // No page, so no gutter: a valley needs two pages facing each other.
    gl.uniform1f(this.#uniform.uGutter, 0);
    gl.uniform2f(this.#uniform.uOrigin, offsetX, 0);
    gl.drawElements(gl.TRIANGLES, this.#mesh.count, gl.UNSIGNED_SHORT, 0);
    gl.uniform1f(this.#uniform.uDeskOnly, 0);
  }

  /** The turning sheet: recto on one face, verso on the other. */
  #drawLeaf(
    offsetX: number,
    line: Crease,
    r: number,
    forward: boolean,
    /**
     * The hinge, for a hard cover: (spine x in page-local units, angle in radians).
     *
     * Null for ordinary stock, which curls. Passed rather than read off `#faces` and
     * `#lastP` here so that the one place deciding "board or sheet" is the same place
     * that already decides the crease and the radius — three facts about one turn,
     * assembled together in `draw()` and handed down as arguments.
     */
    hinge: readonly [spineX: number, phi: number] | null,
  ): void {
    const gl = this.#gl;
    const front = this.textures.get(this.#faces.leafFront);
    const back = this.textures.get(this.#faces.leafBack);

    // A leaf face with no texture still falls back to flat paper — unlike a base page, which is
    // skipped, the leaf has to be drawn or the turn has no sheet in it at all. So it is reported
    // instead: `incomplete` is how a harness sees a turn that ran on paper colour.
    if (!front || !back) this.#skipped = true;

    this.#bindFace(0, front);
    this.#bindFace(1, back);
    gl.uniform1f(this.#uniform.uHasFace, front ? 1 : 0);
    gl.uniform1f(this.#uniform.uHasBack, back ? 1 : 0);
    gl.uniform1f(this.#uniform.uWrap, 1);
    gl.uniform3f(this.#uniform.uCrease, line.nx, line.ny, line.d);
    gl.uniform1f(this.#uniform.uRadius, r);
    gl.uniform1f(this.#uniform.uHard, hinge ? 1 : 0);
    // Bound unconditionally. A stale hinge behind `uHard = 0` would be harmless today,
    // but leaving a uniform holding the last turn's numbers is how the flap slot's lit
    // side went wrong for a renderer that was not drawing it.
    gl.uniform2f(this.#uniform.uHinge, hinge ? hinge[0] : 0, hinge ? hinge[1] : 0);
    // The sheet receives the shadow only where it is still flat — that region is the
    // same plane as the base pages, which is the plane the map was built for. Its
    // curled part would need a map built for a curved receiver, and the crease
    // occlusion is already doing that job where it matters.
    gl.uniform1f(this.#uniform.uHasShadow, this.#shadowFade);
    gl.uniform1f(this.#uniform.uDeskOnly, 0);
    /*
     * The leaf's gutter, at each end of the turn — see uLeafGutter in the shader. A side gets one
     * only if its resting spread has one: the turn's faces name -1 for the empty half of a cover
     * or back-page spread, which is exactly the side that rests solo.
     */
    const forwardLeaf = forward;
    const startSide = forwardLeaf ? this.#faces.baseLeft : this.#faces.baseRight;
    const landSide = forwardLeaf ? this.#faces.baseRight : this.#faces.baseLeft;
    gl.uniform1f(this.#uniform.uGutter, this.#faces.gutter ? (forwardLeaf ? 1 : -1) : 0);
    gl.uniform2f(this.#uniform.uLeafGutter, startSide >= 0 ? 1 : 0, landSide >= 0 ? 1 : 0);
    // Which edge the sheet is bound along, so the fore-edge rim skips it. A forward turn
    // is bound at x = 0 and a backward one at x = w — `spineFor` in geometry.ts.
    // `forward ? -1 : 1`, with no null check on the progress: `#drawLeaf` is reached only from
    // `draw()` under `if (turn && this.#lastCrease)`, and `#lastP` is assigned from that same
    // `turn` a few lines earlier, so the guard that used to be here could not be false.
    gl.uniform1f(this.#uniform.uSpine, forward ? -1 : 1);
    gl.uniform2f(this.#uniform.uOrigin, offsetX, 0);
    gl.drawElements(gl.TRIANGLES, this.#mesh.count, gl.UNSIGNED_SHORT, 0);
  }

  #bindFace(unit: number, texture: WebGLTexture | null): void {
    const gl = this.#gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  }

  /**
   * Draw one curled frame and put the resting frame straight back, in the same task.
   *
   * Measured 2026-12-02: after a few seconds without a curled frame, the first curled frames cost
   * the GPU about 100ms, and on a display where the canvas is an overlay the compositor waits for
   * them — so a turn stutters 33–100ms around its third frame, every turn, for a reader who looks
   * at a spread for more than a few seconds. Reproduced on this renderer alone (10s idle: 3 of 3).
   * Unrelated heavy drawing beforehand did not help (3 of 3), nor did running the shadow passes
   * offscreen (3 of 3); switching the cast shadow off nearly did (1 of 3, 33ms), and one curled frame
   * did (0 of 3) for at least 1.5s and not for 3. So what goes cold is the curl itself, shadow and
   * all, and this is the smallest thing measured to warm it. `CurlWarmth` in the viewer repeats it.
   *
   * `faces` are the pages the next turn would use, so the frame touches what that turn will. Only
   * the second draw survives the task: a WebGL canvas presents what its buffer holds when the task
   * ends, and that is the resting frame, drawn exactly as `draw(null)` always draws it.
   */
  warm(faces: CurlFaces): void {
    if (this.lost) return;
    const rest = this.#faces;
    const { h } = this.#size;
    // A stand-in turn, part way over — its numbers do not matter, only that the curl is drawn.
    const p = 0.3;
    this.#faces = faces;
    this.draw({
      dir: 1,
      cornerY: h,
      px: cornerX(p, 1, this.#size),
      py: arcY(p, h),
      p,
      dragging: false,
      peel: false,
    });
    this.#faces = rest;
    this.draw(null);
  }

  /**
   * How much of each half the leaf drawn last certainly covers, or null at rest. See `leafCover`:
   * the viewer sizes the book's paper and drop shadow from this on a spread with one side only.
   */
  cover(): LeafCover | null {
    if (this.#lastP === null) return null;
    return leafCover({
      p: this.#lastP,
      crease: this.#lastCrease,
      hard: this.#lastHard,
      dir: this.#lastDir,
      size: this.#size,
    });
  }

  debugState(): CurlDebugState {
    return {
      p: this.#lastP,
      crease: this.#lastCrease,
      radius: this.#lastRadius,
      faces: this.#faces,
      frames: this.#frames,
      shadow: this.#lastShadow,
      incomplete: this.#skipped,
      resident: this.textures.resident(),
    };
  }

  destroy(): void {
    const gl = this.#gl;
    this.#detachLost?.();
    this.#detachLost = null;
    this.textures.destroy();
    if (this.#targets) destroyShadowTargets(gl, this.#targets);
    gl.deleteBuffer(this.#grid);
    gl.deleteBuffer(this.#index);
    gl.deleteBuffer(this.#quad);
    gl.deleteVertexArray(this.#vao);
    gl.deleteVertexArray(this.#quadVao);
    gl.deleteProgram(this.#leaf);
    gl.deleteProgram(this.#shadow);
    gl.deleteProgram(this.#blur);
  }
}

/**
 * How well the mesh can draw a barrel of radius `r`, 0 to 1 — the CPU twin of `resolved` in the leaf
 * shader. Below one grid cell of half-circumference (πR) one triangle spans the whole barrel and its
 * shading is an artefact; above two cells the barrel is drawn. Used to fade the cast shadow with it.
 */
export function barrelResolved(r: number, size: PageSize): number {
  const cell = size.w / MESH_COLS;
  const t = Math.min(1, Math.max(0, (Math.PI * r - cell) / cell));
  return t * t * (3 - 2 * t);
}

function compile(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("curl: no program");

  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertexSource],
    [gl.FRAGMENT_SHADER, fragmentSource],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error("curl: no shader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      // Surfaced rather than swallowed: `create()` turns this into a null and a silent
      // fallback, and without the log there is nothing to debug a shader by.
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`curl: shader failed to compile\n${log}`);
    }
    gl.attachShader(program, shader);
    // Flagged for deletion now; the driver keeps it alive until the program goes.
    gl.deleteShader(shader);
  }

  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`curl: program failed to link\n${log}`);
  }
  return program;
}
