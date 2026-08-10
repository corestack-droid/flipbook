import type { Manifest, Overlay, Page, TextSpan } from "@flipbook/core";
import { autoplayUrl, embedUrl } from "@flipbook/core/embed";

/** Percentage from a normalised 0..1 value. */
const pct = (n: number) => `${(n * 100).toFixed(4)}%`;

export interface PageElements {
  root: HTMLElement;
  image: HTMLImageElement;
  textLayer: HTMLElement;
}

/**
 * Build the DOM for one page.
 *
 * Pages are real DOM, not canvas, specifically so links stay real anchors and
 * text stays real text — a canvas flipbook is invisible to screen readers and
 * unselectable, which is the gap we set out to close (SPEC.md §2). The fold
 * clips and reflects this subtree directly.
 */
export function buildPage(
  manifest: Manifest,
  page: Page,
  onNavigate: (index: number) => void,
): PageElements {
  const root = document.createElement("div");
  root.className = "fb-page";
  root.dataset.index = String(page.index);
  // Covers are stiff; interior leaves bend.
  const isCover = page.index === 0 || page.index === manifest.pageCount - 1;
  root.dataset.density = isCover ? "hard" : "soft";

  // The blur placeholder lives on the page, not the image: the image fades in
  // from opacity 0, and opacity would take its own background down with it —
  // leaving the placeholder invisible for precisely the window it exists for.
  if (page.lqip) {
    root.style.backgroundImage = `url("${page.lqip}")`;
  }

  const image = document.createElement("img");
  image.className = "fb-page__img";
  image.alt = `Page ${page.index + 1}`;
  image.draggable = false;
  // Always eager: a page is only ever built when it is about to occupy a slot,
  // so lazy loading adds latency here without saving a single request.
  image.loading = "eager";
  image.decoding = "async";
  /*
   * Density descriptors, not width descriptors.
   *
   * `w` plus `sizes` is the more precise mechanism and is wrong for this book.
   * Two reasons, both structural.
   *
   * The `w` descriptor has to state each file's true pixel width, and ours are
   * encoded `withoutEnlargement` — a page whose master came out under 1600px
   * produces a `compact` and a `screen` that are the same size, and the manifest
   * does not record what that size turned out to be. Declaring nominal widths
   * there would be declaring something we have not measured.
   *
   * And `sizes` resolves against *layout* width, which for this book is not the
   * painted width: the frame is laid out in design units and scaled by a
   * transform, so an image the browser believes is 600px wide paints at 429.
   * Feeding it the layout width picks a source for a page size that never
   * appears on screen.
   *
   * `1x`/`2x` says the thing we actually mean — a Retina display gets the sharp
   * image, everyone else stops paying to decode one — and it cannot lie about a
   * width, because it never states one.
   */
  if (page.images.compact) {
    image.srcset = `${page.images.compact} 1x, ${page.images.screen} 2x`;
  }
  image.src = page.images.screen;
  if (image.complete) root.classList.add("is-loaded");
  image.addEventListener("load", () => root.classList.add("is-loaded"));
  root.append(image);

  if (page.links.length > 0) {
    const layer = document.createElement("div");
    layer.className = "fb-page__links";
    for (const link of page.links) {
      const [x, y, w, h] = link.rect;
      const anchor = document.createElement("a");
      anchor.className = "fb-link";
      anchor.style.cssText = `left:${pct(x)};top:${pct(y)};width:${pct(w)};height:${pct(h)}`;
      if (link.target.type === "url") {
        anchor.href = link.target.url;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.title = link.target.url;
      } else {
        const target = link.target.page;
        anchor.href = `#page=${target + 1}`;
        anchor.title = `Go to page ${target + 1}`;
        anchor.addEventListener("click", (event) => {
          event.preventDefault();
          onNavigate(target);
        });
      }
      // The book listens for drags on the page surface; without this a click on
      // a link starts a page turn instead of following the link.
      anchor.addEventListener("pointerdown", (e) => e.stopPropagation());
      layer.append(anchor);
    }
    root.append(layer);
  }

  if (page.overlays && page.overlays.length > 0) {
    root.append(buildOverlays(page.overlays, onNavigate));
  }

  const textLayer = document.createElement("div");
  textLayer.className = "fb-page__text";
  root.append(textLayer);

  return { root, image, textLayer };
}

/**
 * Populate the selectable/readable text layer once the text arrives.
 *
 * Spans are positioned but visually transparent: they sit over the rendered
 * image so selection and screen-reader order match what the reader sees.
 */
export function fillTextLayer(layer: HTMLElement, spans: TextSpan[]): void {
  if (spans.length === 0) return;
  const fragment = document.createDocumentFragment();
  for (const span of spans) {
    const [x, y, w, h] = span.rect;
    const el = document.createElement("span");
    el.className = "fb-text";
    el.style.cssText = `left:${pct(x)};top:${pct(y)};width:${pct(w)};height:${pct(h)}`;
    el.textContent = span.text;
    fragment.append(el);
  }
  layer.replaceChildren(fragment);
}

/**
 * Swap in a larger raster variant on zoom.
 *
 * Only reachable for books published without their source PDF — otherwise
 * magnification re-renders as vector, which is sharper at any scale. Falls back
 * to the screen render when no zoom variant was produced.
 */
export function setResolution(
  image: HTMLImageElement,
  page: Page,
  zoomed: boolean,
): void {
  const wanted = zoomed
    ? (page.images.zoom ?? page.images.screen)
    : page.images.screen;

  /*
   * The srcset has to be taken off, or none of this does anything.
   *
   * `src` is not a candidate once `srcset` has any: the browser resolves the candidate list
   * and `src` is only the fallback for a UA that cannot. So the whole function was inert on
   * every page `buildPage` gave a srcset to, which is every page the encoder produced a
   * `compact` for. Writing `src = …zoom.webp` set the attribute, the browser re-ran
   * selection, picked `compact 1x` again, and `currentSrc` never moved.
   *
   * Visible on a 1x display on a book published without its PDF source — the one
   * configuration where this function is the *only* path to a sharper page, because
   * `#zoomPage` tries the vector renderer first and only falls through to here when there is
   * no PDF. Magnify to 2.4× and the page was still the 960px compact raster, upscaled.
   * A 2x display hid it: `screen 2x` is the candidate there, and screen is what the
   * unmagnified page was already showing, so the bug looked like "zoom does not sharpen
   * much" rather than "zoom does nothing".
   *
   * Restored on the way back down rather than left empty, so an unmagnified page goes on
   * choosing by display density the way `buildPage` set it up to — see the density-descriptor
   * note there. Both attributes are written together for that reason: they are one decision.
   */
  const srcset = page.images.compact
    ? `${page.images.compact} 1x, ${page.images.screen} 2x`
    : "";
  const nextSrcset = zoomed ? "" : srcset;
  if (image.dataset.wanted === wanted && image.srcset === nextSrcset) return;

  // Decode first, swap second.
  //
  // Assigning `src` on a *visible* image throws away the frame it is currently
  // painting and leaves the element blank until the new bytes decode — which is
  // the blink you see when zooming. Fetching and decoding into a detached image
  // first puts the bitmap in the memory cache, so the assignment that follows
  // paints in the same frame.
  //
  // The probe has to fetch what the element will actually end up showing, and once the
  // srcset is being restored that is not `wanted` — it is whichever candidate the display's
  // density picks, which is the same rule `1x`/`2x` states. Probing `screen` and then
  // handing a 1x display `compact` would decode the wrong file and leave the blink this is
  // here to prevent.
  const density = (globalThis.devicePixelRatio || 1) > 1;
  const candidate =
    nextSrcset === "" || density ? wanted : (page.images.compact ?? wanted);
  const probe = new Image();
  probe.src = candidate;
  const swap = () => {
    // Another zoom may have landed while we were decoding; last writer wins.
    if (image.dataset.wanted !== wanted) return;
    image.srcset = nextSrcset;
    image.src = wanted;
  };
  image.dataset.wanted = wanted;
  if (probe.decode) probe.decode().then(swap, swap);
  else probe.onload = probe.onerror = swap;
}

/** The canvas vector zoom paints into, created on first use. */
export function ensureZoomCanvas(root: HTMLElement): HTMLCanvasElement {
  const existing = root.querySelector<HTMLCanvasElement>(".fb-page__zoom");
  if (existing) return existing;

  const canvas = document.createElement("canvas");
  canvas.className = "fb-page__zoom";
  root.append(canvas);
  return canvas;
}

export function clearZoomCanvas(root: HTMLElement): void {
  root.querySelector(".fb-page__zoom")?.remove();
  // `is-vector` is what reveals the canvas, so it cannot outlive one. Left
  // behind, the next zoom's fresh canvas is shown at full opacity before
  // anything has been painted into it.
  root.classList.remove("is-vector");
}

/**
 * Authored overlays, over the page render.
 *
 * Positioned in percentages from the normalised rect, so they hold at any zoom and
 * need nothing recomputed on resize.
 *
 * Media is created paused with `preload="metadata"` — the bytes are not fetched
 * until something plays, so a book with a video on page 40 costs nothing to open.
 * `playOverlays` and `pauseOverlays` below are what start and stop them, driven by
 * the fold rather than by the elements themselves: video that keeps playing on a
 * page nobody is looking at is audible from the wrong place, and video that tries
 * to render mid-fold cannot be clipped by `clip-path` the way an image can.
 */
function buildOverlays(overlays: Overlay[], onNavigate: (page: number) => void): HTMLElement {
  const layer = document.createElement("div");
  layer.className = "fb-page__overlays";

  for (const overlay of overlays) {
    const [x, y, w, h] = overlay.rect;
    const box = document.createElement(overlay.kind === "link" ? "a" : "div");
    box.className = `fb-ov fb-ov--${overlay.kind}`;
    box.style.cssText = `left:${pct(x)};top:${pct(y)};width:${pct(w)};height:${pct(h)}`;
    if (overlay.label) box.title = overlay.label;

    switch (overlay.kind) {
      case "link": {
        const anchor = box as HTMLAnchorElement;
        if (overlay.target.type === "url") {
          anchor.href = overlay.target.url;
          anchor.target = "_blank";
          anchor.rel = "noopener noreferrer";
          if (!overlay.label) anchor.title = overlay.target.url;
        } else {
          const target = overlay.target.page;
          anchor.href = `#page=${target + 1}`;
          if (!overlay.label) anchor.title = `Go to page ${target + 1}`;
          anchor.addEventListener("click", (event) => {
            event.preventDefault();
            onNavigate(target);
          });
        }
        break;
      }

      case "image": {
        // A button, not a bare div: opening a larger view is an action, and this
        // has to be reachable from a keyboard.
        const button = document.createElement("button");
        button.type = "button";
        button.className = "fb-ov__hit";
        button.setAttribute("aria-label", overlay.label ?? "Open image");
        const thumb = document.createElement("img");
        thumb.src = overlay.url;
        thumb.alt = overlay.label ?? "";
        thumb.loading = "lazy";
        button.append(thumb);
        button.addEventListener("click", () => openLightbox(overlay.url, overlay.label));
        box.append(button);
        break;
      }

      case "video": {
        const video = document.createElement("video");
        video.className = "fb-ov__media";
        video.src = overlay.url;
        if (overlay.poster) video.poster = overlay.poster;
        video.loop = overlay.loop;
        video.muted = overlay.muted;
        // `playsInline` or iOS takes the video fullscreen the moment it plays,
        // which throws the reader out of the book entirely.
        video.playsInline = true;
        video.preload = "metadata";
        // Controls only when there is something to control. A muted decorative
        // loop with a scrub bar over it stops reading as part of the page.
        video.controls = !overlay.muted;
        box.append(video);
        break;
      }

      case "audio": {
        const audio = document.createElement("audio");
        audio.className = "fb-ov__audio";
        audio.src = overlay.url;
        audio.loop = overlay.loop;
        audio.preload = "metadata";
        audio.controls = true;
        box.append(audio);
        break;
      }

      case "embed": {
        // Built lazily behind a poster click. An iframe cannot be clipped by the
        // fold, and three YouTube players mounted at once is a megabyte of
        // third-party script for pages nobody has reached.
        const button = document.createElement("button");
        button.type = "button";
        button.className = "fb-ov__hit fb-ov__play";
        button.setAttribute("aria-label", overlay.label ?? "Play video");
        button.addEventListener("click", () => {
          const frame = document.createElement("iframe");
          // Normalised here as well as when it was saved, so a book whose overlays
          // predate that fix — or a hand-written manifest — still gets a URL that can
          // be framed. Autoplay is added because this is a click: mounting a player
          // that then needs a second press on YouTube's own button is the other half
          // of "the video does not play".
          frame.src = autoplayUrl(embedUrl(overlay.url));
          frame.className = "fb-ov__frame";
          frame.allow = "autoplay; fullscreen; picture-in-picture";
          frame.referrerPolicy = "strict-origin-when-cross-origin";
          frame.setAttribute("allowfullscreen", "");
          box.replaceChildren(frame);
        });
        box.append(button);
        break;
      }
    }

    // The book takes drags on the page surface to turn pages. Without this, using
    // a video's scrub bar folds the page instead.
    box.addEventListener("pointerdown", (event) => event.stopPropagation());
    layer.append(box);
  }

  return layer;
}

/** Play whatever is on this page. Called when the book comes to rest. */
export function playOverlays(root: HTMLElement): void {
  for (const media of root.querySelectorAll<HTMLVideoElement>("video.fb-ov__media")) {
    // Only the decorative loops start themselves. One with controls is a video
    // somebody chose to watch, and starting it for them is presumptuous.
    if (media.muted) void media.play().catch(() => {});
  }
}

/** Pause everything, everywhere. Called the moment a turn begins. */
export function pauseOverlays(root: HTMLElement): void {
  for (const media of root.querySelectorAll<HTMLMediaElement>("video.fb-ov__media, audio.fb-ov__audio")) {
    if (!media.paused) media.pause();
  }
}

/**
 * A tapped image overlay, full size.
 *
 * Deliberately plain: one image, a dark ground, and every obvious way out —
 * clicking anywhere, Escape, or the close button. A lightbox that traps someone
 * is worse than no lightbox.
 */
function openLightbox(url: string, label?: string): void {
  const scrim = document.createElement("div");
  scrim.className = "fb-lightbox";
  scrim.setAttribute("role", "dialog");
  scrim.setAttribute("aria-modal", "true");
  if (label) scrim.setAttribute("aria-label", label);

  const image = document.createElement("img");
  image.src = url;
  image.alt = label ?? "";

  const close = document.createElement("button");
  close.type = "button";
  close.className = "fb-lightbox__close";
  close.setAttribute("aria-label", "Close");
  close.textContent = "\u00d7";

  const dismiss = () => {
    scrim.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") dismiss();
  };

  scrim.addEventListener("click", dismiss);
  document.addEventListener("keydown", onKey);

  scrim.append(image, close);
  document.body.append(scrim);
  close.focus();
}
