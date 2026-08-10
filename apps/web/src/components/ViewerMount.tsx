"use client";

import { useEffect, useRef } from "react";
import { createTracker } from "@/lib/track";

interface FlipbookInstance {
  destroy(): void;
  setTheme(theme: Record<string, unknown>): void;
  /** Live overlay editing, so placing one does not need a page reload. */
  setOverlays(page: number, overlays: unknown[]): void;
  readonly theme: {
    effect?: string;
    palette?: string;
    typePair?: string;
    accent?: string | null;
    typeScale?: number;
    controls?: Record<string, boolean>;
    /**
     * Reading direction. Read once when the viewer builds its root, so the editor
     * seeds a toggle from it but cannot preview a change to it live.
     */
    rtl?: boolean;
    /** How many pages show at once. Changing it re-measures the book. */
    disposition?: "adaptive" | "double" | "single";
    /*
     * The stage behind the book: one setting with three sources — an uploaded picture, a flat
     * colour, or a built-in treatment. Whichever was chosen last is the one that shows.
     */
    backgroundUrl?: string | null;
    backgroundColor?: string | null;
    backgroundPreset?: string | null;
    /** Only meaningful for an uploaded picture. */
    backgroundSize?: "cover" | "contain" | "tile" | "stretch";
    backgroundPosition?: string;
    backgroundOpacity?: number;
    backgroundBlur?: number;
    /*
     * How the paper is treated. All optional and all absent on a book published before they
     * existed, so the editor seeds them as `!== false` — the same reading the viewer uses.
     */
    pageDepth?: boolean;
    pageEdges?: boolean;
    pageShadow?: boolean;
    roundedCorners?: boolean;
    /** Geometry rather than paint: changing it re-measures the book. */
    centreSingle?: boolean;
  };
}

declare global {
  interface Window {
    Flipbook?: {
      mount: (
        target: HTMLElement,
        options: { manifestUrl: string; chrome?: "full" | "minimal"; onPageView?: (page: number) => void },
      ) => Promise<FlipbookInstance>;
    };
    /** The mounted book, so the design panel can re-theme it live. */
    flipbook?: FlipbookInstance;
  }
}

/**
 * Host the standalone viewer bundle.
 *
 * The viewer is not a React component and must not become one — it is the
 * artefact that gets iframed into other people's sites, so it stays framework
 * free and this shim just gives it an element to live in (SPEC.md §3).
 */
export function ViewerMount({
  manifestUrl,
  slug,
  chrome = "full",
  onPageView,
}: {
  manifestUrl: string;
  /** Omit to mount without analytics — the embed opts in explicitly. */
  slug?: string;
  chrome?: "full" | "minimal";
  /**
   * Also told when a page is reached.
   *
   * The tracker is wired inside; this is for anything else that needs to know —
   * currently the email gate, which counts pages before it interrupts. Passed
   * through rather than layered on top so there is one subscription to the viewer.
   */
  onPageView?: (page: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Held in a ref so the mount effect can stay out of its dependencies: an inline
  // arrow from a parent would otherwise remount the whole book on every render.
  const notify = useRef(onPageView);
  notify.current = onPageView;

  useEffect(() => {
    const target = ref.current;
    if (!target) return;

    let book: FlipbookInstance | null = null;
    let cancelled = false;
    // The viewer has fired `onPageView` since it was written; until now nothing
    // was listening (FEATURE_GAP.md — the one open differentiator).
    const tracker = slug ? createTracker(slug) : null;

    const mount = () => {
      if (cancelled || !window.Flipbook) return;
      void window.Flipbook
        .mount(target, {
          manifestUrl,
          chrome,
          onPageView: (page) => {
            tracker?.onPageView(page);
            notify.current?.(page);
          },
        })
        .then((instance) => {
          if (cancelled) { instance.destroy(); return; }
          book = instance;
          window.flipbook = instance;
        });
    };

    if (window.Flipbook) {
      mount();
    } else {
      // The bundle is loaded by a plain <script> in the page; wait for it.
      const script = document.getElementById("flipbook-bundle");
      script?.addEventListener("load", mount, { once: true });
    }

    return () => {
      cancelled = true;
      if (window.flipbook === book) delete window.flipbook;
      book?.destroy();
      tracker?.destroy();
    };
    // `onPageView` is deliberately absent here — see the ref above.
  }, [manifestUrl, chrome, slug]);

  return <div ref={ref} className="viewer__book" />;
}
