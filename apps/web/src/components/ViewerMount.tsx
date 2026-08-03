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
}: {
  manifestUrl: string;
  /** Omit to mount without analytics — the embed opts in explicitly. */
  slug?: string;
  chrome?: "full" | "minimal";
}) {
  const ref = useRef<HTMLDivElement>(null);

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
        .mount(target, { manifestUrl, chrome, onPageView: tracker?.onPageView })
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
  }, [manifestUrl, chrome, slug]);

  return <div ref={ref} className="viewer__book" />;
}
