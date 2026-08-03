"use client";

import { useEffect } from "react";

/**
 * Scroll reveal, matching the brand's `[data-reveal]` / `.ns-revealed` pattern.
 *
 * The CSS starts these at `opacity: 0`, which makes this load-bearing rather
 * than decorative: anything the observer misses is content nobody ever sees. So
 * it does not trust intersection entries alone.
 *
 * Each callback sweeps every remaining target and reveals anything that has
 * reached the viewport *or* already scrolled past above it. A fast flick or an
 * anchor jump can move an element from below the fold to off-screen-above
 * between two frames, and an entry-only implementation leaves exactly those
 * permanently invisible — measured, not theorised: jumping to the page bottom
 * left one of nine hidden.
 */
export function Reveal() {
  useEffect(() => {
    const targets = new Set(
      document.querySelectorAll<HTMLElement>("[data-reveal]"),
    );
    if (targets.size === 0) return;

    const reveal = (node: HTMLElement) => {
      node.classList.add("is-revealed");
      targets.delete(node);
    };

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      for (const node of targets) reveal(node);
      return;
    }

    let observer: IntersectionObserver;

    const sweep = () => {
      for (const node of [...targets]) {
        const rect = node.getBoundingClientRect();
        const arrived = rect.top < window.innerHeight * 0.88;
        const passed = rect.bottom < 0;
        if (arrived || passed) reveal(node);
      }
      if (targets.size === 0) observer.disconnect();
    };

    observer = new IntersectionObserver(sweep);
    for (const node of targets) observer.observe(node);

    // Anything already on screen at mount reveals now, rather than waiting for a
    // scroll that may never come on a short page.
    sweep();

    return () => observer.disconnect();
  }, []);

  return null;
}
