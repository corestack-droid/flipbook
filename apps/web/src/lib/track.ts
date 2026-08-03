/**
 * Reader event batching.
 *
 * The viewer already fires `onPageView` per page and nothing consumed it. This
 * turns that into one request per session instead of one per page: events queue
 * in memory and flush on `visibilitychange` via `sendBeacon`, which is the only
 * transport a browser will honour while a tab is closing.
 *
 * No cookie, no id that outlives the tab, nothing about the reader. The book
 * gets embedded on other people's sites and must not arrive as a tracker they
 * did not agree to ship.
 */

type Kind = "open" | "page" | "close";

interface Event {
  kind: Kind;
  page?: number;
  dwellMs?: number;
}

/** Flush early if a reader is deep into a long document. */
const FLUSH_AT = 40;

export function createTracker(slug: string) {
  // Per-tab and per-load. `crypto.randomUUID` needs a secure context; an embed
  // on plain http is exactly where it would be missing, so fall back.
  const sessionId =
    globalThis.crypto?.randomUUID?.() ??
    `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  let queue: Event[] = [];
  let lastPageAt = performance.now();
  let closed = false;

  const flush = (beacon = false) => {
    if (queue.length === 0) return;
    const body = JSON.stringify({ sessionId, events: queue });
    queue = [];
    const url = `/api/books/${slug}/events`;

    // `sendBeacon` survives the page going away; fetch does not.
    if (beacon && navigator.sendBeacon?.(url, new Blob([body], { type: "application/json" }))) {
      return;
    }
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  };

  const push = (event: Event) => {
    if (closed) return;
    queue.push(event);
    if (queue.length >= FLUSH_AT) flush();
  };

  push({ kind: "open" });

  const onPageView = (page: number) => {
    const now = performance.now();
    push({ kind: "page", page, dwellMs: Math.round(now - lastPageAt) });
    lastPageAt = now;
  };

  // `visibilitychange` rather than `unload`: Safari and mobile Chrome routinely
  // never fire unload, and a backgrounded tab may never come back.
  const onHidden = () => {
    if (document.visibilityState !== "hidden" || closed) return;
    push({ kind: "close", dwellMs: Math.round(performance.now() - lastPageAt) });
    closed = true;
    flush(true);
  };
  document.addEventListener("visibilitychange", onHidden);

  return {
    onPageView,
    destroy() {
      document.removeEventListener("visibilitychange", onHidden);
      if (!closed) {
        closed = true;
        flush(true);
      }
    },
  };
}
