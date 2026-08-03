"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Overlay, OverlayKind } from "@flipbook/core";

/**
 * Place overlays by drawing on the page.
 *
 * Deliberately *not* part of the viewer bundle. That artefact is served to every
 * reader and iframed into other people's sites; an authoring surface has no
 * business in it. This works entirely off the DOM the viewer already produces —
 * `.fb-page[data-index]` inside a slot — and needs no new viewer API at all.
 *
 * It can also take pointer events without a fight, because turns start only at a
 * corner: a drag in the middle of a page is already something the fold declines.
 * Stopping propagation covers the corners.
 *
 * Positions are read back as fractions of the page element's own box, which is
 * what makes them survive a zoom, a resize and a re-render — the same normalised
 * rect the manifest stores.
 */

interface Placed {
  /** Page index this box belongs to. */
  page: number;
  /** Live screen rect of that page element. */
  box: DOMRect;
}

/** A rect being drawn, in page-relative fractions. */
interface Draft {
  page: number;
  rect: [number, number, number, number];
}

const KINDS: [OverlayKind, string, string][] = [
  ["link", "Link", "Opens a URL, or jumps to another page"],
  ["image", "Image", "Opens larger when clicked"],
  ["video", "Video", "A short muted loop, played in place"],
  ["embed", "Embed", "YouTube or Vimeo, loaded on click"],
  ["audio", "Audio", "Plays with controls"],
];

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
/** Smallest rectangle worth having: below this it is unhittable, and the API says so too. */
const MIN = 0.02;

export function OverlayEditor({
  slug,
  pageCount,
  initialKind = "link",
  onClose,
}: {
  slug: string;
  pageCount: number;
  /** Chosen in the sidebar before this opened, so it starts on the right kind. */
  initialKind?: OverlayKind;
  onClose: () => void;
}) {
  const [pages, setPages] = useState<Placed[]>([]);
  const [byPage, setByPage] = useState<Record<number, Overlay[]>>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<{ page: number; id: string } | null>(null);
  const [kind, setKind] = useState<OverlayKind>(initialKind);
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const [target, setTarget] = useState<"url" | "page">("url");
  const [jump, setJump] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Rect being dragged, before it is saved — so the box follows the pointer. */
  const [live, setLive] = useState<{ id: string; rect: [number, number, number, number] } | null>(
    null,
  );
  /**
   * The live gesture.
   *
   * `draw` makes a new rectangle; `move` slides an existing one; `resize` pulls its
   * bottom-right corner. One ref rather than three pieces of state: a gesture is a
   * single thing, and splitting it is how a half-finished drag survives into the
   * next one.
   */
  const gesture = useRef<
    | { mode: "draw"; page: number; x0: number; y0: number; box: DOMRect }
    | {
        mode: "move" | "resize";
        page: number;
        id: string;
        box: DOMRect;
        start: { x: number; y: number };
        from: [number, number, number, number];
      }
    | null
  >(null);

  /**
   * Track where the visible pages are.
   *
   * Polled rather than observed. The pages move for reasons no single observer
   * sees — a turn, a zoom, a window resize, the sidebar opening — and five cheap
   * measurements a second is less machinery than three observers that still miss
   * a case.
   */
  const measure = useCallback(() => {
    const found: Placed[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      ".fb-slot--left .fb-page, .fb-slot--right .fb-page",
    )) {
      const index = Number(el.dataset.index);
      const box = el.getBoundingClientRect();
      if (Number.isFinite(index) && box.width > 8) found.push({ page: index, box });
    }
    setPages(found);
  }, []);

  useEffect(() => {
    measure();
    const timer = setInterval(measure, 200);
    window.addEventListener("resize", measure);
    return () => {
      clearInterval(timer);
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  // The manifest is the source of truth for what is already placed.
  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch(`/api/books/${slug}`);
        const json = (await response.json()) as { manifest: string | null };
        if (!json.manifest) return;
        const manifest = (await (await fetch(json.manifest)).json()) as {
          pages: { index: number; overlays?: Overlay[] }[];
        };
        const map: Record<number, Overlay[]> = {};
        for (const page of manifest.pages) {
          if (page.overlays?.length) map[page.index] = page.overlays;
        }
        setByPage(map);
      } catch {
        setError("Could not load what is already on these pages.");
      }
    })();
  }, [slug]);

  const save = async (page: number, overlays: Overlay[]) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/books/${slug}/overlays`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ page, overlays }),
      });
      const json = (await response.json().catch(() => null)) as
        | { overlays?: Overlay[]; error?: string }
        | null;
      if (!response.ok) {
        setError(json?.error ?? "Could not save that.");
        return false;
      }
      // The server's version, not ours: it assigns ids and rounds the rect.
      const saved = json?.overlays ?? [];
      setByPage((current) => ({ ...current, [page]: saved }));
      // And show it in the book immediately. This used to reload the page, which
      // is tolerable once and unusable while dragging something around.
      window.flipbook?.setOverlays(page, saved);
      return true;
    } catch {
      setError("Could not reach the server.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Screen point → fraction of the page it was drawn on. */
  const toFraction = (box: DOMRect, clientX: number, clientY: number) => ({
    x: clamp01((clientX - box.left) / box.width),
    y: clamp01((clientY - box.top) / box.height),
  });

  const onDown = (event: React.PointerEvent, placed: Placed) => {
    if (event.button !== 0) return;
    // The fold only takes a press at a corner, but a corner is still a corner.
    event.stopPropagation();
    event.preventDefault();
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    const start = toFraction(placed.box, event.clientX, event.clientY);
    gesture.current = { mode: "draw", page: placed.page, x0: start.x, y0: start.y, box: placed.box };
    setSelected(null);
    setDraft({ page: placed.page, rect: [start.x, start.y, 0, 0] });
  };

  const onMove = (event: React.PointerEvent) => {
    const drag = gesture.current;
    if (!drag) return;

    if (drag.mode === "draw") {
      const now = toFraction(drag.box, event.clientX, event.clientY);
      setDraft({
        page: drag.page,
        rect: [
          Math.min(drag.x0, now.x),
          Math.min(drag.y0, now.y),
          Math.abs(now.x - drag.x0),
          Math.abs(now.y - drag.y0),
        ],
      });
      return;
    }

    const now = toFraction(drag.box, event.clientX, event.clientY);
    const dx = now.x - drag.start.x;
    const dy = now.y - drag.start.y;
    const [x, y, w, h] = drag.from;

    if (drag.mode === "move") {
      // Clamped so a box cannot be pushed off the page — the API refuses that, and
      // finding out on release is a worse way to learn it.
      setLive({
        id: drag.id,
        rect: [clamp01(Math.min(x + dx, 1 - w)), clamp01(Math.min(y + dy, 1 - h)), w, h],
      });
    } else {
      setLive({
        id: drag.id,
        rect: [x, y, Math.max(MIN, Math.min(w + dx, 1 - x)), Math.max(MIN, Math.min(h + dy, 1 - y))],
      });
    }
  };

  const onUp = async () => {
    const drag = gesture.current;
    gesture.current = null;
    if (!drag) return;

    if (drag.mode === "draw") {
      // Anything this small is a click that slipped, not a rectangle. The API would
      // refuse it anyway; refusing it here avoids a pointless round trip and an
      // error message for something nobody meant to do.
      setDraft((current) =>
        current && current.rect[2] >= MIN && current.rect[3] >= MIN ? current : null,
      );
      return;
    }

    // Saved on release rather than per frame: a drag is one edit, and a PUT per
    // pointermove would be dozens of writes for a single intention.
    const moved = live;
    setLive(null);
    if (!moved) return;
    const overlays = (byPage[drag.page] ?? []).map((o) =>
      o.id === moved.id ? { ...o, rect: moved.rect } : o,
    );
    await save(drag.page, overlays);
  };

  /** Grab an existing box to move it, or its corner to resize it. */
  const grab = (
    event: React.PointerEvent,
    mode: "move" | "resize",
    placed: Placed,
    overlay: Overlay,
  ) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    setDraft(null);
    setSelected({ page: placed.page, id: overlay.id });
    gesture.current = {
      mode,
      page: placed.page,
      id: overlay.id,
      box: placed.box,
      start: toFraction(placed.box, event.clientX, event.clientY),
      from: overlay.rect,
    };
  };

  const commit = async () => {
    if (!draft) return;
    const base = { id: crypto.randomUUID(), rect: draft.rect, ...(label ? { label } : {}) };
    let overlay: Overlay;
    switch (kind) {
      case "link":
        overlay =
          target === "page"
            ? { ...base, kind: "link", target: { type: "page", page: jump - 1 } }
            : { ...base, kind: "link", target: { type: "url", url: value } };
        break;
      case "video":
        overlay = { ...base, kind: "video", url: value, loop: true, muted: true };
        break;
      case "audio":
        overlay = { ...base, kind: "audio", url: value, loop: false };
        break;
      case "image":
        overlay = { ...base, kind: "image", url: value };
        break;
      default:
        overlay = { ...base, kind: "embed", url: value };
    }

    const existing = byPage[draft.page] ?? [];
    if (await save(draft.page, [...existing, overlay])) {
      setDraft(null);
      setValue("");
      setLabel("");
    }
  };

  const remove = async (page: number, id: string) => {
    const kept = (byPage[page] ?? []).filter((o) => o.id !== id);
    if (await save(page, kept)) setSelected(null);
  };

  /** Upload a file and use it as this overlay's source. */
  const upload = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("kind", kind === "video" ? "video" : kind === "audio" ? "audio" : "image");
      const response = await fetch(`/api/books/${slug}/media`, { method: "POST", body: form });
      const json = (await response.json().catch(() => null)) as
        | { url?: string; error?: string }
        | null;
      if (!response.ok || !json?.url) {
        setError(json?.error ?? "That file could not be used.");
        return;
      }
      setValue(json.url);
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  };

  const needsUrl = kind !== "link" || target === "url";
  const canUpload = kind === "image" || kind === "video" || kind === "audio";

  return (
    <>
      {/* One surface per visible page, pinned over it. */}
      {pages.map((placed) => {
        const overlays = byPage[placed.page] ?? [];
        const style = {
          left: placed.box.left,
          top: placed.box.top,
          width: placed.box.width,
          height: placed.box.height,
        };
        return (
          <div
            key={placed.page}
            className="place"
            style={style}
            onPointerDown={(event) => onDown(event, placed)}
            onPointerMove={onMove}
            onPointerUp={() => void onUp()}
          >
            <span className="place__tag">Page {placed.page + 1}</span>

            {overlays.map((overlay) => {
              // The dragged rect wins while a gesture is in flight, so the box
              // tracks the pointer instead of jumping on release.
              const rect = live?.id === overlay.id ? live.rect : overlay.rect;
              return (
                <div
                  key={overlay.id}
                  className={`place__box${selected?.id === overlay.id ? " is-on" : ""}`}
                  style={{
                    left: `${rect[0] * 100}%`,
                    top: `${rect[1] * 100}%`,
                    width: `${rect[2] * 100}%`,
                    height: `${rect[3] * 100}%`,
                  }}
                  onPointerDown={(event) => grab(event, "move", placed, overlay)}
                  onPointerMove={onMove}
                  onPointerUp={() => void onUp()}
                >
                  <span>{overlay.kind}</span>
                  {/* Its own handle, so a corner pull resizes rather than moves. */}
                  <span
                    className="place__grip"
                    onPointerDown={(event) => grab(event, "resize", placed, overlay)}
                    onPointerMove={onMove}
                    onPointerUp={() => void onUp()}
                  />
                </div>
              );
            })}

            {draft?.page === placed.page ? (
              <span
                className="place__draft"
                style={{
                  left: `${draft.rect[0] * 100}%`,
                  top: `${draft.rect[1] * 100}%`,
                  width: `${draft.rect[2] * 100}%`,
                  height: `${draft.rect[3] * 100}%`,
                }}
              />
            ) : null}
          </div>
        );
      })}

      <div className="place-panel">
        <div className="place-panel__head">
          <b>Interactions</b>
          <button type="button" className="place-panel__x" onClick={onClose} aria-label="Done">
            ×
          </button>
        </div>

        {selected ? (
          <>
            <p className="field__note">
              Selected. Drag it to move, pull the corner to resize, or delete it.
            </p>
            <div className="row__actions">
              <button
                className="btn btn--outline btn--sm"
                type="button"
                disabled={busy}
                onClick={() => void remove(selected.page, selected.id)}
              >
                {busy ? "Removing…" : "Delete this one"}
              </button>
              <button
                className="btn btn--outline btn--sm"
                type="button"
                onClick={() => setSelected(null)}
              >
                Deselect
              </button>
            </div>
          </>
        ) : !draft ? (
          <p className="field__note">
            Drag a rectangle on either page to place something on it. Existing ones
            are outlined — click to select.
          </p>
        ) : (
          <>
            <label className="field">
              <span>What is it</span>
              <select value={kind} onChange={(event) => setKind(event.target.value as OverlayKind)}>
                {KINDS.map(([id, name, note]) => (
                  <option key={id} value={id}>
                    {name} — {note}
                  </option>
                ))}
              </select>
            </label>

            {kind === "link" ? (
              <label className="field">
                <span>Goes to</span>
                <select
                  value={target}
                  onChange={(event) => setTarget(event.target.value as "url" | "page")}
                >
                  <option value="url">A web address</option>
                  <option value="page">Another page in this book</option>
                </select>
              </label>
            ) : null}

            {kind === "link" && target === "page" ? (
              <label className="field">
                <span>Page number</span>
                <input
                  type="number"
                  min={1}
                  max={pageCount}
                  value={jump}
                  onChange={(event) => setJump(Number(event.target.value))}
                />
              </label>
            ) : null}

            {needsUrl ? (
              <label className="field">
                <span>{kind === "embed" ? "Embed URL" : "Address or file"}</span>
                <input
                  type="url"
                  value={value}
                  placeholder={
                    kind === "embed" ? "https://www.youtube.com/embed/…" : "https://…"
                  }
                  onChange={(event) => setValue(event.target.value)}
                />
              </label>
            ) : null}

            {canUpload ? (
              <label className={`btn btn--outline btn--sm${busy ? " is-busy" : ""}`}>
                {busy ? "Uploading…" : "…or upload a file"}
                <input
                  type="file"
                  hidden
                  accept={
                    kind === "video"
                      ? "video/mp4,video/webm"
                      : kind === "audio"
                        ? "audio/mpeg,audio/mp4,audio/ogg,audio/wav"
                        : "image/png,image/jpeg,image/webp,image/gif"
                  }
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    event.target.value = "";
                    if (file) void upload(file);
                  }}
                />
              </label>
            ) : null}

            <label className="field">
              <span>Label (for screen readers, and the tooltip)</span>
              <input
                type="text"
                value={label}
                placeholder="Optional"
                onChange={(event) => setLabel(event.target.value)}
              />
            </label>

            {error ? <p className="field__error">{error}</p> : null}

            <div className="row__actions">
              <button
                className="btn btn--teal btn--sm"
                type="button"
                disabled={busy || (needsUrl && value.trim().length === 0)}
                onClick={() => void commit()}
              >
                {busy ? "Saving…" : "Place it"}
              </button>
              <button
                className="btn btn--outline btn--sm"
                type="button"
                onClick={() => setDraft(null)}
              >
                Cancel
              </button>
            </div>
          </>
        )}

        {error && !draft ? <p className="field__error">{error}</p> : null}
      </div>
    </>
  );
}
