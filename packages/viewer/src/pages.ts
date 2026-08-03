import type { Manifest, Page, TextSpan } from "@flipbook/core";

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
  if (image.src.endsWith(wanted)) return;

  // Decode first, swap second.
  //
  // Assigning `src` on a *visible* image throws away the frame it is currently
  // painting and leaves the element blank until the new bytes decode — which is
  // the blink you see when zooming. Fetching and decoding into a detached image
  // first puts the bitmap in the memory cache, so the assignment that follows
  // paints in the same frame.
  const probe = new Image();
  probe.src = wanted;
  const swap = () => {
    // Another zoom may have landed while we were decoding; last writer wins.
    if (image.dataset.wanted === wanted) image.src = wanted;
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
