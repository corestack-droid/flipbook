"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FoldController,
  foldGeom,
  originFor,
  maxLeaf,
  spreadAt,
  type TurnState,
} from "@flipbook/fold";
import { CataloguePageView } from "./Page";
import { PAGE_WIDTH, RATIO_HEIGHT, type CataloguePage, type CatalogueConfig, type Product } from "./types";

/**
 * The book shell.
 *
 * Geometry, the spine constraint and the tween all come from `@flipbook/fold` —
 * the same engine the PDF viewer uses. Only the page content differs: there,
 * rendered images; here, real DOM. That was the point of extracting it.
 *
 * Per-frame fold state is deliberately held in a ref and written straight to
 * the DOM rather than through React state. At 60fps a re-render of the page
 * tree would blow the frame budget — see the PDF viewer, where doing structural
 * work per frame cost a 117ms stall.
 */

const SPREAD_MIN_WIDTH = 980;

const MemoPage = memo(CataloguePageView);

export function CatalogueBook({
  pages,
  config,
  onOpenProduct,
}: {
  pages: CataloguePage[];
  config: CatalogueConfig;
  onOpenProduct: (product: Product) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const flapRef = useRef<HTMLDivElement>(null);
  const flapMirrorRef = useRef<HTMLDivElement>(null);
  const glossRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);

  const [leaf, setLeaf] = useState(0);
  const [viewport, setViewport] = useState({ w: 1200, h: 800 });
  const [turnDir, setTurnDir] = useState<0 | 1 | -1>(0);

  const size = useMemo(
    () => ({ w: PAGE_WIDTH, h: RATIO_HEIGHT[config.pageRatio] }),
    [config.pageRatio],
  );

  const spread = viewport.w >= SPREAD_MIN_WIDTH;
  const { left, right } = spreadAt(leaf, spread);
  const solo =
    !spread ||
    !(left >= 0 && left < pages.length && right >= 0 && right < pages.length);
  const bookW = solo ? size.w : size.w * 2;
  const leaves = maxLeaf(pages.length, spread);

  // The measured box is already inset by the stage's padding, so these are just
  // breathing room for the page-edge stack and the cast shadow.
  const scale = Math.min(
    Math.max(240, viewport.w - (spread ? 108 : 44)) / bookW,
    Math.max(240, viewport.h - 24) / size.h,
    1.2,
  );

  // Refs the controller reads, so it never closes over stale render values.
  const state = useRef({ leaf, spread, leaves, size, bookW, scale, solo });
  state.current = { leaf, spread, leaves, size, bookW, scale, solo };

  const controller = useMemo(
    () =>
      new FoldController({
        size,
        leafCount: () => state.current.leaves,
        currentLeaf: () => state.current.leaf,
        flipMs: () => config.flipMs,
        onTurn: (turn) => paintFold(turn),
        onCommit: (dir) => {
          setTurnDir(0);
          setLeaf((current) => Math.min(Math.max(current + dir, 0), state.current.leaves));
        },
      }),
    // Rebuilding on ratio or speed change is fine; both are rare.
    [size, config.flipMs],
  );

  /** Per-frame: transforms and clip paths only, straight to the DOM. */
  const paintFold = useCallback((turn: TurnState | null) => {
    const flap = flapRef.current;
    const mirror = flapMirrorRef.current;
    const gloss = glossRef.current;
    if (!flap || !mirror || !gloss) return;

    if (!turn) {
      flap.classList.remove("is-folding");
      if (leftRef.current) leftRef.current.style.clipPath = "none";
      if (rightRef.current) rightRef.current.style.clipPath = "none";
      return;
    }

    const forward = turn.dir > 0;
    const origin = originFor(turn.dir, turn.cornerY, state.current.size);
    const g = foldGeom(origin, { x: turn.px, y: turn.py }, state.current.size);

    const folding = forward ? rightRef.current : leftRef.current;
    const resting = forward ? leftRef.current : rightRef.current;
    if (folding) folding.style.clipPath = g.baseClip;
    if (resting) resting.style.clipPath = "none";

    flap.classList.add("is-folding");
    mirror.style.clipPath = g.flapClip;
    mirror.style.transform = g.matrix;
    gloss.style.clipPath = g.flapClip;
    gloss.style.transform = g.matrix;
    gloss.style.setProperty("--crease", `${Math.round(g.angle / 3) * 3}deg`);

    const lift = Math.round(Math.sin(Math.PI * turn.p) * 16 + 4);
    flap.style.filter = `drop-shadow(${forward ? -lift : lift}px ${Math.round(
      lift * 0.7,
    )}px ${Math.round(lift * 0.8 + 4)}px rgb(38 32 22 / 30%))`;
  }, []);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;

    const measure = () => {
      const rect = box.getBoundingClientRect();
      setViewport({ w: rect.width, h: rect.height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    measure();
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => controller.destroy(), [controller]);

  // — gestures —

  const toLocal = useCallback((clientX: number, clientY: number, rect: DOMRect) => {
    const { bookW: w, scale: s, size: sz } = state.current;
    const originX = rect.left + rect.width / 2 - (w * s) / 2;
    const originY = rect.top + rect.height / 2 - (sz.h * s) / 2;
    return { x: (clientX - originX) / s, y: (clientY - originY) / s };
  }, []);

  const dragRect = useRef<DOMRect | null>(null);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      dragRect.current = rect;
      const local = toLocal(event.clientX, event.clientY, rect);
      setTurnDir(local.x > state.current.bookW / 2 ? 1 : -1);
      // Declines unless the press is on a corner, in which case the event is
      // left for whatever is under it.
      if (controller.pointerDown(local, state.current.bookW, event.clientX)) {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    },
    [controller, toLocal],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const rect = dragRect.current;
      if (!rect || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      controller.pointerMove(
        toLocal(event.clientX, event.clientY, rect),
        state.current.bookW,
        event.clientX,
      );
    },
    [controller, toLocal],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      controller.pointerUp();
      dragRect.current = null;
    },
    [controller],
  );

  // Native and non-passive: React registers wheel handlers passively, which
  // makes preventDefault a no-op and lets the browser's back-swipe eat it.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      const span = state.current.size.w * state.current.scale * 0.55;
      if (controller.wheel(event.deltaX, event.deltaY, span)) event.preventDefault();
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [controller]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.key === "ArrowRight") controller.go(1);
      if (event.key === "ArrowLeft") controller.go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [controller]);

  const forward = turnDir >= 0;
  const pageX = solo ? 0 : size.w;
  const flapIndex = spread ? (forward ? 2 * leaf + 1 : 2 * leaf - 2) : leaf + (forward ? 1 : -1);
  const underIndex = spread ? (forward ? 2 * leaf + 2 : 2 * leaf - 3) : leaf + (forward ? 1 : -1);

  const renderPage = (index: number) =>
    pages[index] ? (
      <MemoPage page={pages[index]} config={config} onOpenProduct={onOpenProduct} />
    ) : null;

  return (
    <div className="c-stage" ref={stageRef}>
      <div
        ref={boxRef}
        className="c-book"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div
          ref={innerRef}
          className={`c-inner${spread ? " is-spread" : ""}${solo ? " is-solo" : ""}`}
          style={{
            width: bookW,
            height: size.h,
            transform: `scale(${scale.toFixed(4)})`,
            ["--page-w" as string]: `${size.w}px`,
            ["--page-h" as string]: `${size.h}px`,
          }}
        >
          <div className="c-desk-shadow" />
          <div className="c-backing c-backing--left" />
          <div className="c-backing c-backing--right" />
          <div
            className="c-edges c-edges--left"
            style={{ width: Math.round(3 + 20 * (leaves ? leaf / leaves : 0)) }}
          />
          <div
            className="c-edges c-edges--right"
            style={{ width: Math.round(3 + 20 * (1 - (leaves ? leaf / leaves : 0))) }}
          />

          <div className="c-slot-page c-slot-page--under" style={{ transform: `translateX(${forward ? pageX : 0}px)` }}>
            {renderPage(underIndex)}
          </div>
          <div ref={leftRef} className="c-slot-page c-slot-page--left">
            {renderPage(left)}
          </div>
          <div ref={rightRef} className="c-slot-page c-slot-page--right" style={{ transform: `translateX(${pageX}px)` }}>
            {renderPage(right)}
          </div>

          <div
            ref={flapRef}
            className="c-slot-page c-slot-page--flap"
            style={{ transform: `translateX(${forward ? pageX : 0}px) translateZ(0)` }}
          >
            <div ref={flapMirrorRef} className="c-flap-mirror">
              {/* Pre-mirrored: the flap is the sheet's reverse face. */}
              <div className="c-flap-face" style={{ transform: `translateX(${size.w}px) scaleX(-1)` }}>
                {renderPage(flapIndex)}
              </div>
            </div>
            <div ref={glossRef} className="c-flap-gloss" />
          </div>
        </div>
      </div>

      <Pager
        leaf={leaf}
        leaves={leaves}
        pages={pages.length}
        spread={spread}
        onPrev={() => controller.go(-1)}
        onNext={() => controller.go(1)}
      />
    </div>
  );
}

function Pager({
  leaf,
  leaves,
  pages,
  spread,
  onPrev,
  onNext,
}: {
  leaf: number;
  leaves: number;
  pages: number;
  spread: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const first = spread ? Math.max(0, 2 * leaf - 1) : leaf;
  const label =
    first === 0
      ? "COVER"
      : first >= pages - 1
        ? `${pages} PAGES`
        : spread
          ? `PP. ${String(first + 1).padStart(2, "0")}–${String(Math.min(first + 2, pages)).padStart(2, "0")}`
          : `PAGE ${String(first + 1).padStart(2, "0")} / ${pages}`;

  // Same shape as the viewer's pager: a floating plate with the rail along its
  // bottom edge, arrows instead of words. Two different toolsets, one language.
  return (
    <div className="c-pager">
      <div className="c-pager__bar">
        <div className="c-pager__row">
          <button type="button" onClick={onPrev} aria-label="Previous page">
            ←
          </button>
          <span className="c-counter">{label}</span>
          <button type="button" onClick={onNext} aria-label="Next page">
            →
          </button>
        </div>
        <div className="c-rail">
          <div
            className="c-rail__fill"
            style={{ width: `${leaves ? (leaf / leaves) * 100 : 100}%` }}
          />
        </div>
      </div>
      <p className="c-hint">Drag a corner · or swipe two fingers</p>
    </div>
  );
}
