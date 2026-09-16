"use client";

import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Dialog } from "@/components/Dialog";
import { OverlayEditor } from "@/components/OverlayEditor";
import { BACKGROUNDS, DEFAULT_LEAD_GATE, type LeadGate, type OverlayKind } from "@flipbook/core";
import {
  PRESETS,
  type PageEffect,
  type TypePairName,
} from "@flipbook/core";
import { workspaceHeaders } from "@/lib/workspace";

/**
 * `?panel=` values that open a dialog on arrival.
 *
 * Named for what a person would type, mapped to the row ids, so a link in an email can
 * point at the thing it is talking about.
 */
const PANELS: Record<string, string> = {
  insights: "stats",
  logo: "logo",
  title: "title",
  effect: "effect",
  background: "palette",
  controls: "controls",
  audio: "audio",
  password: "password",
  leads: "leads",
  interactions: "interactions",
  replace: "replace",
};

/** Survives the reload a successful logo upload triggers. */
const LOGO_NOTE_KEY = "quire.logoNote";

/**
 * The editor sidebar.
 *
 * Persistent and grouped, rather than one slide-over holding everything. The
 * point is inventory: a row per capability, labelled, visible before you click.
 * A panel that hides the whole product behind a "Design" button makes a fairly
 * capable tool look like a viewer with a colour picker.
 *
 * Each row opens a dialog rather than expanding in place. Expanding in place pushed
 * the thing being edited down the column while it was edited, and a long panel
 * scrolled the sidebar out from under itself. A dialog keeps the book fully visible
 * and gives every panel the same frame: a title, a way out, a footer that does not
 * move as the content changes.
 *
 * The exception is Interactions, whose rows turn on placing mode instead — the next
 * thing to do there is drag a rectangle on the page, and a dialog would be covering
 * exactly what you are pointing at.
 *
 * Everything here is wired. Nothing is listed that does not work.
 */

const TYPE_LABELS: Record<TypePairName, string> = {
  garamond: "Garamond & Helvetica",
  bodoni: "Bodoni & Archivo",
  lora: "Lora & Jost",
};

const EFFECTS: [PageEffect, string, string][] = [
  ["magazine", "Magazine", "Corner fold, two-page spread"],
  ["book", "Book", "Fold with harder covers"],
  ["album", "Album", "Fold, softer corners"],
  ["notebook", "Notebook", "Fold with a stitched spine"],
  ["slideshow", "Slide", "One page, sliding across"],
  ["cards", "Cards", "A deck, thrown off the top"],
  ["coverflow", "Coverflow", "Swinging in perspective"],
  ["onepage", "One page", "Plain cross-fade"],
];

/**
 * Split the way the reference product splits them, and for the same reason: one tab is about what the
 * reader may *do* with the document, the other about how they move through it. Mixing
 * "Download the PDF" with "Previous / next page" in one grid of eight made both harder
 * to find.
 */
const SHOW_HIDE_LABELS = {
  download: "Download the PDF",
  print: "Print the pages",
  share: "Share button",
  fullscreen: "Fullscreen",
  thumbnails: "Page thumbnails",
  toc: "Table of contents",
  search: "Search",
  sound: "Page-turn sound",
  bookmarks: "Let readers mark pages",
} as const;

const NAVIGATION_LABELS = {
  prevNext: "Previous / next page",
  firstLast: "First / last page",
  zoom: "Zoom button",
  slider: "Drag the progress rail",
} as const;

const CONTROL_LABELS = { ...SHOW_HIDE_LABELS, ...NAVIGATION_LABELS };

type ControlName = keyof typeof CONTROL_LABELS;

/**
 * Which controls are on unless a book says otherwise.
 *
 * Only these two differ from "on": the page-turn sound, and the end-jumps, which are
 * two more buttons in the bar for something most readers never reach for.
 */
const OFF_BY_DEFAULT = new Set<ControlName>(["sound", "firstLast", "bookmarks"]);

/**
 * What can be placed on a page.
 *
 * Listed in the sidebar rather than hidden behind one "Interactions" row, because the
 * kind is the first decision — you know whether you are adding a link or a video before
 * you know where it goes. Choosing one turns on placing mode with that kind selected.
 */
const KINDS: [OverlayKind, keyof typeof ICONS, string][] = [
  ["link", "link", "Link"],
  ["image", "image", "Image"],
  ["video", "video", "Video"],
  ["audio", "audio", "Audio"],
  ["embed", "embed", "Web"],
];

/**
 * The colour swatches, and why ten hand-picked ones rather than a picker.
 *
 * Almost every request is "something plain that stays out of the way", and a wheel makes that
 * a decision about hue and saturation instead of a single click. White and black at the ends
 * for the two most-asked-for, eight in between with enough spread that neighbours are not
 * arguing. The hex field is there for anything else, including a brand colour.
 */
const BACKGROUND_COLORS = [
  "#ffffff",
  "#000000",
  "#8b7cf6",
  "#7ee06a",
  "#e2574c",
  "#f8dd72",
  "#e8e8e8",
  "#ef7fd0",
  "#4a86e8",
  "#6c7a89",
] as const;

/** The nine keyword positions, in reading order so the list reads like the stage. */
const BACKGROUND_POSITIONS = [
  "top left", "top center", "top right",
  "center left", "center", "center right",
  "bottom left", "bottom center", "bottom right",
] as const;

const ICONS = {
  title: "M4 7h16M4 12h10M4 17h7",
  effect: "M4 5h7v14H4zM13 5h7v14h-7z",
  palette: "M12 3a9 9 0 100 18h1a2 2 0 002-2 2 2 0 012-2h1a3 3 0 003-3 9 9 0 00-9-9zM7.5 10.5h.01M10.5 7.5h.01M14.5 7.5h.01",
  type: "M4 6h16M9 6v13M15 6v13",
  controls: "M4 8h11M19 8h1M4 16h5M13 16h7M15 6v4M9 14v4",
  saved: "M6 3h12v18l-6-4-6 4z",
  link: "M9 15l6-6M11 6l1-1a4 4 0 116 6l-1 1M13 18l-1 1a4 4 0 11-6-6l1-1",
  qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z",
  embed: "M8 8l-4 4 4 4M16 8l4 4-4 4",
  stats: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  lock: "M4.5 10.5h15v10h-15zM8 10.5V7.5a4 4 0 018 0v3",
  logo: "M4 15.5l4.5-5 3.5 4 2.5-3 5.5 6M4 5h16v14H4zM8.5 9.5h.01",
  swap: "M4 8h12l-3-3M20 16H8l3 3",
  place: "M4 4h16v16H4zM9 9h6v6H9z",
  mail: "M3 6.5h18v11H3zM3 7l9 6 9-6",
  audio: "M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 010 7M18.5 5.5a9 9 0 010 13",
  image: "M4 5h16v14H4zM4 15.5l4.5-5 3.5 4 2.5-3 5.5 6M8.5 9.5h.01",
  video: "M4 5h16v14H4zM10 9l5 3-5 3z",
  copy: "M9 9h11v11H9zM4 15V4h11",
} as const;

/**
 * The five settings that describe the paper rather than the effect.
 *
 * All five live in the draft, which is what gives them a live preview and the same
 * debounced save as everything else in the panel — unlike right-to-left, which needs a
 * reload to be seen, and the disposition, which has its own saver. Even `centreSingle`,
 * which moves the sheet rather than repainting it: the viewer re-measures the book when
 * it changes, so `setTheme` is enough.
 */
type PaperKey = "pageDepth" | "pageEdges" | "pageShadow" | "roundedCorners" | "centreSingle";

/**
 * What each one is unless the book says otherwise.
 *
 * Every one of these is the book as it was drawn before it was a setting, corners included
 * — square is what a trimmed page is. So turning a book's five switches to their defaults
 * is a no-op on its appearance, which is the property that let these ship without touching
 * a single published book.
 */
const PAPER_DEFAULT: Record<PaperKey, boolean> = {
  pageDepth: true,
  pageEdges: true,
  pageShadow: true,
  roundedCorners: false,
  centreSingle: true,
};

const PAPER_LABELS: Record<PaperKey, string> = {
  pageDepth: "Show page depth",
  pageEdges: "Page edges",
  pageShadow: "Show page shadow",
  roundedCorners: "Rounded corners",
  centreSingle: "Centre a lone page",
};

interface Draft {
  title: string;
  subtitle: string;
  effect: PageEffect;
  typePair: TypePairName;
  typeScale: number;
  controls: Record<string, boolean>;
  /** The background, as one setting with three sources. See the Background row. */
  backgroundColor: string | null;
  backgroundSize: "cover" | "contain" | "tile" | "stretch";
  backgroundPosition: string;
  backgroundOpacity: number;
  backgroundBlur: number;
  pageDepth: boolean;
  pageEdges: boolean;
  pageShadow: boolean;
  roundedCorners: boolean;
  centreSingle: boolean;
}

interface SavedTemplate {
  id: string;
  name: string;
  theme: Record<string, unknown>;
}

interface Analytics {
  totals: { sessions: number; readingMs: number };
  completion: { rate: number; dropOffAfterFirstPage: number };
  pages: { page: number; sessions: number }[];
  pageCount: number;
}

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

/**
 * A labelled switch.
 *
 * The markup was written out in full in both panels that use switches — twelve lines each,
 * with the `role`, the `aria-checked` and the class dance repeated per toggle — which is
 * fine for two and was already wrong at nine.
 *
 * At module scope for the reason given on `Row`: a component declared inside `Editor` gets a
 * new function identity on every render, and React compares element types by reference, so
 * every keystroke would unmount these and mount replacements.
 */
function Switch({
  label,
  on,
  onToggle,
}: {
  label: string;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className={`toggle${on ? " is-on" : ""}`}
      onClick={onToggle}
    >
      <span>{label}</span>
      <i aria-hidden="true" />
    </button>
  );
}

const asEffect = (v: unknown): PageEffect =>
  EFFECTS.some(([id]) => id === v) ? (v as PageEffect) : "magazine";
const asTypePair = (v: unknown): TypePairName =>
  typeof v === "string" && v in TYPE_LABELS ? (v as TypePairName) : "lora";

const duration = (ms: number) => {
  if (ms < 1000) return "0s";
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
};

/**
 * What every sidebar row needs from the editor around it.
 *
 * Passed by context rather than as props so that `Row` can live at module scope without
 * seventeen call sites each threading three more arguments. Module scope is the point: see
 * the note on `Row`.
 */
const RowShell = createContext<{
  open: string | null;
  setOpen: (id: string | null) => void;
  mounted: boolean;
} | null>(null);

/**
 * A row in the sidebar, and the dialog it opens.
 *
 * The body is passed as children exactly as it was when these expanded in place, so every
 * panel moved into a dialog without being rewritten. The dialog is portalled to the body
 * rather than rendered here: it is `position: fixed`, and a fixed element inside a scrolling
 * sidebar is positioned against whichever ancestor happens to establish a containing block.
 *
 * `title` overrides the row's label where the dialog wants to say more than the row has room
 * for.
 *
 * **Defined here, not inside `Editor`, and that is load-bearing.** It used to be declared in
 * the editor's body, which gave it a new function identity on every render — and React
 * compares element types by reference, so every state update unmounted each row and mounted a
 * replacement. The dialog went with it, taking `useState(0)` for the active tab: choosing a
 * palette on the Palette tab saved the palette, remounted the dialog, and dropped the reader
 * back on Image. The flicker was the remount. Anything else with local state inside a panel —
 * a scroll position, a half-typed field, focus — was being thrown away by the same mechanism.
 */
function Row({
  id,
  icon,
  label,
  title,
  hint,
  tabs,
  wide,
  footer,
  children,
}: {
  id: string;
  icon: keyof typeof ICONS;
  label: string;
  title?: string;
  hint?: string;
  tabs?: string[];
  wide?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode | ((tab: number) => React.ReactNode);
}) {
  const shell = useContext(RowShell);
  if (!shell) return null;
  const { open, setOpen, mounted } = shell;
  return (
    <div className={`row${open === id ? " is-open" : ""}`}>
      <button
        type="button"
        className="row__head"
        aria-haspopup="dialog"
        aria-expanded={open === id}
        onClick={() => setOpen(open === id ? null : id)}
      >
        <span className="row__icon">
          <Icon name={icon} />
        </span>
        <span className="row__label">{label}</span>
        {hint ? <span className="row__hint">{hint}</span> : null}
        <span className="row__chev" aria-hidden="true">
          ›
        </span>
      </button>
      {open === id && mounted
        ? createPortal(
            <Dialog
              title={title ?? label}
              tabs={tabs}
              wide={wide}
              footer={footer}
              onClose={() => setOpen(null)}
            >
              {children}
            </Dialog>,
            document.body,
          )
        : null}
    </div>
  );
}

export function Editor({
  slug,
  pageUrl,
  embedUrl,
  initialTitle,
  initialSubtitle,
  openPanel,
  initialProtected,
  initialLogoUrl,
  initialAudioUrl,
  pageCount,
}: {
  slug: string;
  pageUrl: string;
  embedUrl: string;
  initialTitle: string;
  initialSubtitle: string;
  openPanel?: string;
  /** Whether the book already has a password, resolved on the server. */
  initialProtected: boolean;
  /** The book's current logo, if it has one. */
  initialLogoUrl: string | null;
  /** The book's soundtrack, if it has one. */
  initialAudioUrl: string | null;
  /** Needed to bound an internal page link. */
  pageCount: number;
}) {
  /**
   * Which dialog is open, or none.
   *
   * Nothing is open by default now that these are dialogs — the sidebar used to open
   * the effect panel on arrival, which was helpful as an expanded row and would be a
   * modal in your face as a dialog. A deep link still opens its panel.
   */
  const [open, setOpen] = useState<string | null>(PANELS[openPanel ?? ""] ?? null);
  /** Portals need a document; this component is rendered on the server first. */
  const [mounted, setMounted] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<SavedTemplate[]>([]);
  const [stats, setStats] = useState<Analytics | null>(null);
  const [locked, setLocked] = useState(initialProtected);
  const [logoUrl, setLogoUrl] = useState<string | null>(initialLogoUrl);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);
  /**
   * An observation about the logo that was just accepted — that it has a solid
   * background, say. Not an error: the logo is stored and in use.
   *
   * Held in `sessionStorage` rather than state because a successful upload reloads
   * the page, which is what makes the viewer pick up the rewritten manifest. A note
   * kept in state would be discarded by the reload it was triggered by.
   */
  const [logoNote, setLogoNote] = useState<string | null>(null);
  /**
   * Reading direction. Kept out of the draft on purpose.
   *
   * Everything in the draft previews live through `setTheme`, and this one cannot: the
   * viewer reads `rtl` when it builds its root element, so changing it has to reload
   * the page to be seen. Leaving it in the draft would mean a toggle that looks like it
   * did nothing.
   */
  const [rtl, setRtl] = useState(false);
  /**
   * How many pages show at once. Kept beside `rtl` and for the same reason: the number
   * of pages on screen changes the layout, not just the paint, so it is saved rather
   * than folded into the live-previewed draft.
   */
  const [disposition, setDisposition] = useState<"adaptive" | "double" | "single">("adaptive");
  /** The stage behind the book: an uploaded picture, or one of the built-in treatments. */
  const [bgUrl, setBgUrl] = useState<string | null>(null);
  const [bgPreset, setBgPreset] = useState<string | null>(null);
  /**
   * The hex field's text, kept apart from the saved colour.
   *
   * Someone typing "#3a" has a valid three-digit colour on the way to a six-digit one, and
   * driving the stage from the input directly would flash through every prefix. This holds
   * what is typed; the colour is committed on blur or Enter.
   */
  const [colourText, setColourText] = useState("");
  const [bgBusy, setBgBusy] = useState(false);
  const [bgError, setBgError] = useState<string | null>(null);
  /**
   * The contents list, loaded lazily and edited locally.
   *
   * Held apart from the theme draft because it is a list rather than a setting: it is
   * saved when the owner says so, not on every keystroke, or typing a chapter name would
   * be one request per letter.
   */
  const [toc, setToc] = useState<{ title: string; page: number }[] | null>(null);
  const [tocMeta, setTocMeta] = useState<{ authored: boolean; hasOutline: boolean }>({
    authored: false,
    hasOutline: false,
  });
  const [tocDirty, setTocDirty] = useState(false);
  const [tocBusy, setTocBusy] = useState(false);
  const [tocError, setTocError] = useState<string | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  /** Which overlay kind the placing surface should open on. */
  const [placingKind, setPlacingKind] = useState<OverlayKind>("link");
  const [gate, setGate] = useState<LeadGate | null>(null);
  const [collected, setCollected] = useState<
    { name: string | null; email: string; collected: string }[] | null
  >(null);
  const [gateBusy, setGateBusy] = useState(false);

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (open !== "toc" || toc) return;
    void fetch(`/api/books/${slug}/toc`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { entries: typeof toc; authored: boolean; hasOutline: boolean } | null) => {
        if (!json) return;
        setToc(json.entries ?? []);
        setTocMeta({ authored: json.authored, hasOutline: json.hasOutline });
      })
      .catch(() => {});
  }, [open, toc, slug]);

  // Loaded once, lazily — nobody needs an address list to pick a palette.
  useEffect(() => {
    if (open !== "leads" || gate) return;
    void fetch(`/api/books/${slug}/leads`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { gate: LeadGate; leads: typeof collected } | null) => {
        if (!json) return;
        setGate(json.gate);
        setCollected(json.leads ?? []);
      })
      .catch(() => {});
  }, [open, gate, slug]);

  async function saveGate(next: Partial<LeadGate>) {
    setGateBusy(true);
    try {
      const response = await fetch(`/api/books/${slug}/leads`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(gate ?? DEFAULT_LEAD_GATE), ...next }),
      });
      const json = (await response.json().catch(() => null)) as { gate?: LeadGate } | null;
      if (json?.gate) setGate(json.gate);
    } finally {
      setGateBusy(false);
    }
  }
  const [audioUrl, setAudioUrl] = useState<string | null>(initialAudioUrl);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [audioBusy, setAudioBusy] = useState(false);

  /** Upload a track and put it on the book, or pass null to take it off. */
  async function setAudio(file: File | null): Promise<void> {
    setAudioBusy(true);
    setAudioError(null);
    try {
      let url: string | null = null;
      if (file) {
        const form = new FormData();
        form.append("file", file);
        form.append("kind", "audio");
        const upload = await fetch(`/api/books/${slug}/media`, { method: "POST", body: form });
        const json = (await upload.json().catch(() => null)) as
          | { url?: string; error?: string }
          | null;
        if (!upload.ok || !json?.url) {
          setAudioError(json?.error ?? "That file could not be used.");
          return;
        }
        url = json.url;
      }
      // Through the theme endpoint, so it lands in the manifest as well as the row
      // — the viewer reads the manifest and nothing else.
      const response = await fetch(`/api/books/${slug}/theme`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audioUrl: url }),
      });
      if (!response.ok) {
        setAudioError("Could not save that.");
        return;
      }
      setAudioUrl(url);
      // The toggle is built when the viewer mounts, so it has to remount to appear
      // or disappear. One reload for a setting nobody changes twice.
      location.reload();
    } catch {
      setAudioError("Could not reach the server.");
    } finally {
      setAudioBusy(false);
    }
  }

  const [swapBusy, setSwapBusy] = useState(false);
  const [swapError, setSwapError] = useState<string | null>(null);

  /**
   * Swap the document, keeping the link.
   *
   * On success the whole page is reloaded rather than the state being patched: the
   * book goes back to `pending`, which is a different screen entirely, and every
   * page image the viewer is holding has just been deleted.
   */
  async function replacePdf(file: File): Promise<void> {
    setSwapBusy(true);
    setSwapError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch(`/api/books/${slug}/replace`, {
        method: "POST",
        body: form,
      });
      if (!response.ok) {
        const json = (await response.json().catch(() => null)) as { error?: string } | null;
        setSwapError(json?.error ?? "That file could not be used.");
        return;
      }
      location.reload();
    } catch {
      setSwapError("Could not reach the server.");
    } finally {
      setSwapBusy(false);
    }
  }

  useEffect(() => {
    try {
      const carried = sessionStorage.getItem(LOGO_NOTE_KEY);
      if (carried) {
        setLogoNote(carried);
        sessionStorage.removeItem(LOGO_NOTE_KEY);
      }
    } catch {
      // No storage, no note. Nothing else depends on it.
    }
  }, []);

  /**
   * Send a logo, or `null` to take it off.
   *
   * The viewer reads the manifest, so the page is reloaded on success rather than
   * the state being patched locally — the header the reader sees is rendered from
   * a file this request just rewrote, and guessing at it here would let the panel
   * and the book disagree.
   */
  async function sendLogo(file: File | null): Promise<void> {
    setLogoBusy(true);
    setLogoError(null);
    try {
      let response: Response;
      if (file) {
        const form = new FormData();
        form.append("file", file);
        response = await fetch(`/api/books/${slug}/logo`, { method: "POST", body: form });
      } else {
        response = await fetch(`/api/books/${slug}/logo`, { method: "DELETE" });
      }
      const json = (await response.json().catch(() => null)) as
        | { logoUrl?: string | null; error?: string; note?: string }
        | null;
      if (!response.ok) {
        setLogoError(json?.error ?? "Could not save that image.");
        return;
      }
      setLogoUrl(json?.logoUrl ?? null);
      try {
        if (json?.note) sessionStorage.setItem(LOGO_NOTE_KEY, json.note);
        else sessionStorage.removeItem(LOGO_NOTE_KEY);
      } catch {
        // Private browsing refuses storage. The logo still saved, which is the point.
      }
      location.reload();
    } catch {
      setLogoError("Could not reach the server.");
    } finally {
      setLogoBusy(false);
    }
  }
  const [lockDraft, setLockDraft] = useState("");
  const [lockError, setLockError] = useState<string | null>(null);
  const [lockBusy, setLockBusy] = useState(false);

  /**
   * Turn the lock on, or off with `null`.
   *
   * The response is what decides the new state, not the request — a 403 from a
   * book that belongs to somebody else has to leave the switch where it was
   * rather than showing a lock that is not there.
   */
  async function setLock(password: string | null): Promise<void> {
    setLockBusy(true);
    setLockError(null);
    try {
      const response = await fetch(`/api/books/${slug}/password`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: password === null ? null : password.trim() }),
      });
      const json = (await response.json().catch(() => null)) as
        | { protected?: boolean; error?: string }
        | null;
      if (!response.ok) {
        setLockError(json?.error ?? "Could not save that.");
        return;
      }
      setLocked(Boolean(json?.protected));
      setLockDraft("");
    } catch {
      setLockError("Could not reach the server.");
    } finally {
      setLockBusy(false);
    }
  }
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const snippet = `<iframe src="${embedUrl}" width="800" height="600" frameborder="0" allowfullscreen></iframe>`;

  // Seed from what the viewer actually loaded, so the sidebar opens showing the
  // book's real state rather than a guess at it.
  useEffect(() => {
    if (draft) return;
    const seed = () => {
      const theme = window.flipbook?.theme;
      if (!theme) return false;
      const colour = theme.backgroundColor ?? null;
      setDraft({
        title: initialTitle,
        subtitle: initialSubtitle,
        effect: asEffect(theme.effect),
        typePair: asTypePair(theme.typePair),
        typeScale: theme.typeScale ?? 1,
        controls: { ...(theme.controls ?? {}) },
        backgroundColor: colour,
        backgroundSize: theme.backgroundSize ?? "cover",
        backgroundPosition: theme.backgroundPosition ?? "center",
        backgroundOpacity: theme.backgroundOpacity ?? 1,
        backgroundBlur: theme.backgroundBlur ?? 0,
        // `?? default` rather than a truthiness check: `false` is a real answer here and
        // has to survive being seeded, or a switch somebody turned off would come back on
        // every time the panel opened.
        pageDepth: theme.pageDepth ?? PAPER_DEFAULT.pageDepth,
        pageEdges: theme.pageEdges ?? PAPER_DEFAULT.pageEdges,
        pageShadow: theme.pageShadow ?? PAPER_DEFAULT.pageShadow,
        roundedCorners: theme.roundedCorners ?? PAPER_DEFAULT.roundedCorners,
        centreSingle: theme.centreSingle ?? PAPER_DEFAULT.centreSingle,
      });
      setColourText(colour ?? "");
      setRtl(theme.rtl === true);
      setDisposition(theme.disposition ?? "adaptive");
      setBgUrl(theme.backgroundUrl ?? null);
      setBgPreset(theme.backgroundPreset ?? null);
      return true;
    };
    if (seed()) return;
    // The viewer bundle loads after hydration, so poll briefly for it.
    const id = setInterval(() => seed() && clearInterval(id), 150);
    return () => clearInterval(id);
  }, [draft, initialTitle, initialSubtitle]);

  useEffect(() => {
    void fetch("/api/templates", { headers: workspaceHeaders() })
      .then((r) => (r.ok ? r.json() : { templates: [] }))
      .then((j: { templates: SavedTemplate[] }) => setSaved(j.templates ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (open !== "stats" || stats) return;
    void fetch(`/api/books/${slug}/analytics`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: Analytics | null) => j && setStats(j))
      .catch(() => {});
  }, [open, stats, slug]);

  /**
   * Duplicate this book and go to the copy.
   *
   * Navigating rather than staying put: the point of copying is to work on the copy,
   * and leaving somebody on the original with a toast saying it worked invites editing
   * the wrong book.
   */
  const copyBook = useCallback(async () => {
    setCopyBusy(true);
    setCopyError(null);
    try {
      const response = await fetch(`/api/books/${slug}/duplicate`, {
        method: "POST",
        headers: workspaceHeaders(),
      });
      const json = (await response.json().catch(() => null)) as
        | { slug?: string; error?: string }
        | null;
      if (!response.ok || !json?.slug) {
        setCopyError(json?.error ?? "Could not copy this book.");
        return;
      }
      location.href = `/b/${json.slug}/edit`;
    } catch {
      setCopyError("Could not reach the server.");
    } finally {
      setCopyBusy(false);
    }
  }, [slug]);

  /** Save the contents list. The viewer reads the manifest, so the page reloads after. */
  const saveToc = useCallback(async () => {
    if (!toc) return;
    setTocBusy(true);
    setTocError(null);
    try {
      const response = await fetch(`/api/books/${slug}/toc`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...workspaceHeaders() },
        body: JSON.stringify({ entries: toc }),
      });
      const json = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setTocError(json?.error ?? "Could not save the contents.");
        return;
      }
      location.reload();
    } catch {
      setTocError("Could not reach the server.");
    } finally {
      setTocBusy(false);
    }
  }, [slug, toc]);

  /** Go back to whatever the PDF itself says. */
  const resetToc = useCallback(async () => {
    setTocBusy(true);
    try {
      await fetch(`/api/books/${slug}/toc`, { method: "DELETE", headers: workspaceHeaders() });
      location.reload();
    } finally {
      setTocBusy(false);
    }
  }, [slug]);

  /**
   * Choose a built-in stage treatment, or clear it.
   *
   * Previewed through `setTheme` before the request goes out, and put back if the
   * request fails — picking a background is a visual decision, and waiting a round trip
   * to see it makes comparing two of them impossible.
   */
  const chooseBackground = useCallback(
    async (preset: string | null) => {
      const before = { url: bgUrl, preset: bgPreset };
      setBgPreset(preset);
      setBgUrl(null);
      setBgError(null);
      setColourText("");
      setDraft((current) => (current ? { ...current, backgroundColor: null } : current));
      window.flipbook?.setTheme({
        backgroundPreset: preset,
        backgroundUrl: null,
        backgroundColor: null,
      });
      const response = await fetch(`/api/books/${slug}/background`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...workspaceHeaders() },
        body: JSON.stringify({ preset }),
      }).catch(() => null);
      if (!response?.ok) {
        setBgPreset(before.preset);
        setBgUrl(before.url);
        setBgError("Could not save that background.");
        window.flipbook?.setTheme({ backgroundPreset: before.preset, backgroundUrl: before.url });
      }
    },
    [slug, bgUrl, bgPreset],
  );

  /** Upload a picture for the stage. */
  const uploadBackground = useCallback(
    async (file: File) => {
      setBgBusy(true);
      setBgError(null);
      try {
        const form = new FormData();
        form.append("file", file);
        const response = await fetch(`/api/books/${slug}/background`, {
          method: "POST",
          body: form,
          headers: workspaceHeaders(),
        });
        const json = (await response.json().catch(() => null)) as
          | { backgroundUrl?: string; error?: string }
          | null;
        if (!response.ok || !json?.backgroundUrl) {
          setBgError(json?.error ?? "Could not save that image.");
          return;
        }
        setBgUrl(json.backgroundUrl);
        setBgPreset(null);
        window.flipbook?.setTheme({ backgroundUrl: json.backgroundUrl, backgroundPreset: null });
      } catch {
        setBgError("Could not reach the server.");
      } finally {
        setBgBusy(false);
      }
    },
    [slug],
  );

  /**
   * Save how many pages show at once.
   *
   * No reload, unlike the reading direction: the viewer re-measures itself when this
   * changes, so the book rearranges under the dialog while it is still open — which is
   * the whole point of a setting you would want to try both ways.
   */
  const saveDisposition = useCallback(
    async (next: "adaptive" | "double" | "single") => {
      const previous = disposition;
      setDisposition(next);
      window.flipbook?.setTheme({ disposition: next });
      const response = await fetch(`/api/books/${slug}/theme`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...workspaceHeaders() },
        body: JSON.stringify({ disposition: next }),
      }).catch(() => null);
      if (!response?.ok) {
        setDisposition(previous);
        window.flipbook?.setTheme({ disposition: previous });
      }
    },
    [slug, disposition],
  );

  /**
   * Save the reading direction and reload.
   *
   * The reload is the point: the viewer sets its root `dir` when it mounts, so this is
   * the only way the change becomes visible without a second mechanism in the viewer
   * for something almost nobody changes twice.
   */
  const saveRtl = useCallback(
    async (next: boolean) => {
      setRtl(next);
      const response = await fetch(`/api/books/${slug}/theme`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...workspaceHeaders() },
        body: JSON.stringify({ rtl: next }),
      }).catch(() => null);
      if (response?.ok) location.reload();
      else setRtl(!next);
    },
    [slug],
  );

  const apply = useCallback(
    (patch: Partial<Draft>) => {
      setDraft((current) => {
        if (!current) return current;
        const next = { ...current, ...patch };
        window.flipbook?.setTheme(next);

        // Debounced: dragging the type-scale slider would otherwise write on
        // every pixel of travel.
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          setSaving(true);
          void fetch(`/api/books/${slug}/theme`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(next),
          })
            .catch(() => {})
            .finally(() => setSaving(false));
        }, 500);

        return next;
      });
    },
    [slug],
  );

  const copy = async (value: string, which: string) => {
    await navigator.clipboard?.writeText(value).catch(() => {});
    setCopied(which);
    setTimeout(() => setCopied(null), 1600);
  };

  const saveTemplate = () => {
    if (!draft) return;
    const name = window.prompt("Name this look", "My template")?.trim();
    if (!name) return;
    void fetch("/api/templates", {
      method: "POST",
      headers: workspaceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ name, theme: draft }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((j: { template: SavedTemplate }) => setSaved((l) => [j.template, ...l]))
      .catch(() => {});
  };

  /**
   * Choose a flat colour for the stage.
   *
   * Clears the picture and the built-in treatment on the way, matching what the endpoint
   * does — the background is one setting, so the last choice made is the one that shows.
   * Anything that is not a hex colour is ignored rather than saved: an empty field or a typo
   * should leave the book alone, not blank it.
   */
  const chooseColour = useCallback(
    (value: string) => {
      const hex = value.trim().toLowerCase();
      const ok = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(hex);
      if (!ok) {
        setColourText(hex);
        if (hex !== "") setBgError("That is not a colour. Try #ffffff.");
        return;
      }
      setBgError(null);
      setColourText(hex);
      setBgUrl(null);
      setBgPreset(null);
      apply({ backgroundColor: hex });
    },
    // `apply` is stable for the life of the row; listing it keeps the lint honest.
    [apply],
  );

  const peak = Math.max(1, ...(stats?.pages ?? []).map((p) => p.sessions));

  /*
   * Memoised so an unrelated state change does not hand consumers a new object. That alone
   * would only re-render them, not remount them — the remount was `Row` being redefined per
   * render — but a stable value keeps the reason for this context obvious.
   */
  const shell = useMemo(() => ({ open, setOpen, mounted }), [open, mounted]);

  return (
    <RowShell.Provider value={shell}>
    <aside className="side">
      {/*
        Rendered here but pinned over the book, because it has to line up with the
        page elements the viewer produced. It is not part of the viewer bundle on
        purpose — that artefact is served to every reader.
      */}
      {placing ? (
        <OverlayEditor
          slug={slug}
          pageCount={pageCount}
          initialKind={placingKind}
          onClose={() => setPlacing(false)}
        />
      ) : null}
      <div className="side__top">
        <button className="btn btn--teal btn--sm" type="button" onClick={() => void copy(pageUrl, "link")}>
          {copied === "link" ? "Copied" : "Share"}
        </button>
        <span className="side__state">{saving ? "Saving…" : "Saved"}</span>
      </div>

      <p className="side__group">Style</p>

      <Row id="title" icon="title" label="Title" hint={draft?.title || "Untitled"}>
        <label className="field">
          <span>Title</span>
          <input
            type="text"
            value={draft?.title ?? ""}
            placeholder="Untitled"
            onChange={(e) => apply({ title: e.target.value })}
          />
        </label>
        <label className="field">
          <span>Subtitle</span>
          <input
            type="text"
            value={draft?.subtitle ?? ""}
            placeholder="Optional"
            onChange={(e) => apply({ subtitle: e.target.value })}
          />
        </label>
      </Row>

      <Row
        id="effect"
        icon="effect"
        label="Page effect"
        hint={EFFECTS.find(([id]) => id === draft?.effect)?.[1]}
        wide
      >
        {/*
          One panel, not two tabs.

          Splitting this in half put the effect on one tab and everything that
          qualifies it on another, so choosing "Slider" and then wondering why
          right-to-left did nothing meant finding a second tab first. The eight
          effects also took a grid of eight cards to say what a select says in one
          line — and the grid was the widest thing in the dialog, which is how a
          list of eight nouns ended up setting the width of the whole panel.

          The note under the select carries the description that used to live on
          each card, so nothing is lost by collapsing them.
        */}
        <label className="field">
          <span>Effect</span>
          <select
            value={draft?.effect ?? "magazine"}
            onChange={(event) => {
              // Matched back through the list rather than cast: the value off a
              // `<select>` is a string, and the draft wants the union.
              const chosen = EFFECTS.find(([id]) => id === event.target.value);
              if (chosen) apply({ effect: chosen[0] });
            }}
          >
            {EFFECTS.map(([effect, label]) => (
              <option key={effect} value={effect}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <p className="field__note">
          {EFFECTS.find(([id]) => id === draft?.effect)?.[2]}
        </p>

        {/*
          Listed in the reference's reading order rather than laid out in its grid.
          `.toggles--grid` is responsive — three columns at this dialog's width, one on a
          phone — so the column count is the stylesheet's answer and this is only the
          sequence. Copying the reference's fixed two columns would mean a breakpoint of
          its own for a list of seven switches.

          Mixed kinds on purpose, and they do not save alike: five are draft fields with a
          live preview, the sound is a control flag, and right-to-left reloads the page.
          That is a difference in plumbing, not in what a reader is choosing, and grouping
          by plumbing is what made this two tabs in the first place.
        */}
        <div className="toggles toggles--grid">
                <Switch
                  label="Sound on page turn"
                  on={draft?.controls?.sound === true}
                  onToggle={() =>
                    apply({
                      controls: {
                        ...(draft?.controls ?? {}),
                        sound: !(draft?.controls?.sound === true),
                      },
                    })
                  }
                />
                <Switch
                  label={PAPER_LABELS.pageDepth}
                  on={draft?.pageDepth ?? PAPER_DEFAULT.pageDepth}
                  onToggle={() =>
                    apply({ pageDepth: !(draft?.pageDepth ?? PAPER_DEFAULT.pageDepth) })
                  }
                />
                <Switch
                  label={PAPER_LABELS.pageEdges}
                  on={draft?.pageEdges ?? PAPER_DEFAULT.pageEdges}
                  onToggle={() =>
                    apply({ pageEdges: !(draft?.pageEdges ?? PAPER_DEFAULT.pageEdges) })
                  }
                />
                <Switch
                  label={PAPER_LABELS.pageShadow}
                  on={draft?.pageShadow ?? PAPER_DEFAULT.pageShadow}
                  onToggle={() =>
                    apply({ pageShadow: !(draft?.pageShadow ?? PAPER_DEFAULT.pageShadow) })
                  }
                />
                <Switch
                  label="Right-to-left read"
                  on={rtl}
                  onToggle={() => void saveRtl(!rtl)}
                />
                <Switch
                  label={PAPER_LABELS.roundedCorners}
                  on={draft?.roundedCorners ?? PAPER_DEFAULT.roundedCorners}
                  onToggle={() =>
                    apply({
                      roundedCorners: !(draft?.roundedCorners ?? PAPER_DEFAULT.roundedCorners),
                    })
                  }
                />
                <Switch
                  label={PAPER_LABELS.centreSingle}
                  on={draft?.centreSingle ?? PAPER_DEFAULT.centreSingle}
                  onToggle={() =>
                    apply({ centreSingle: !(draft?.centreSingle ?? PAPER_DEFAULT.centreSingle) })
                  }
                />
              </div>
              <p className="field__note">
                Depth is the block of leaves at the fore edge, thickening on one side as the
                book is read; page edges resolve it into individual sheets rather than one
                solid edge. A lone page is a cover, or the back of an even-length book —
                centred it stands on its own, uncentred it keeps the half of the spread it
                belongs to.
              </p>
              <p className="field__note">
                Right-to-left swaps which way the pages turn and which arrow key goes
                forward, for Arabic, Hebrew and Farsi documents. Changing it reloads the page.
              </p>

              <div className="field">
                <span>Pages on screen</span>
                <div className="choices">
                  {(
                    [
                      ["adaptive", "Adaptive", "Two pages when they fit, one when they do not"],
                      ["double", "Always two", "A spread even on a phone"],
                      ["single", "Always one", "One page at a time, whatever the width"],
                    ] as const
                  ).map(([value, label, note]) => (
                    <label
                      key={value}
                      className={`choice${disposition === value ? " is-active" : ""}`}
                    >
                      <input
                        type="radio"
                        name="disposition"
                        checked={disposition === value}
                        onChange={() => void saveDisposition(value)}
                      />
                      <span>
                        {label}
                        <em>{note}</em>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
              <p className="field__note">
                Adaptive pairs portrait pages into a spread and shows landscape ones on
                their own — two landscape pages side by side make a strip, and one fills
                the window far better.
              </p>
      </Row>

      <Row
        id="palette"
        icon="palette"
        label="Background"
        /* What the background is, rather than a palette name that no longer means anything. */
        hint={bgUrl ? "Image" : draft?.backgroundColor ? draft.backgroundColor : bgPreset ? bgPreset : "None"}
        tabs={["Image", "Color", "Style"]}
        wide
      >
        {/*
          Keyed, and all three of them, because React reconciles these branches by
          position rather than by which tab they belong to.

          Image renders `<label class="btn"><input type="file"></label>` and Color
          renders `<label class="field--hex"><input type="text" value={…}></label>` at
          the same index, so switching tabs kept the *same DOM input* and changed its
          type — and with it took an input that had no `value` prop and gave it one,
          which React reports as an uncontrolled input becoming controlled. The hex
          field would also have inherited whatever the file input had.

          A key per branch makes them separate subtrees, so one unmounts and the other
          mounts. Same root cause as the tab that reverted to Image on every click:
          identity that React infers from position is identity nobody chose.
        */}
        {(tab) =>
          tab === 0 ? (
            <Fragment key="image">
              <div className="stagegrid">
                {/* "None" first, so undoing a choice is where you look for it. */}
                <button
                  type="button"
                  className={`stage stage--none${!bgUrl && !bgPreset ? " is-active" : ""}`}
                  onClick={() => void chooseBackground(null)}
                  title="No background — a plain white stage"
                >
                  <span className="stage__none">None</span>
                </button>

                {BACKGROUNDS.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    className={`stage${bgPreset === b.id ? " is-active" : ""}`}
                    style={{ backgroundImage: b.css }}
                    onClick={() => void chooseBackground(b.id)}
                    title={b.label}
                  >
                    <span className="stage__label">{b.label}</span>
                  </button>
                ))}

                {bgUrl ? (
                  <button
                    type="button"
                    className="stage is-active"
                    style={{ backgroundImage: `url("${bgUrl}")` }}
                    title="Your image"
                  >
                    <span className="stage__label">Yours</span>
                  </button>
                ) : null}
              </div>

              {bgError ? <p className="field__error">{bgError}</p> : null}

              <div className="row__actions">
                <label className={`btn btn--outline btn--sm${bgBusy ? " is-busy" : ""}`}>
                  {bgBusy ? "Uploading…" : bgUrl ? "Replace image" : "Upload an image"}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    hidden
                    disabled={bgBusy}
                    onChange={(event) => {
                      const file = event.target.files?.[0] ?? null;
                      event.target.value = "";
                      if (file) void uploadBackground(file);
                    }}
                  />
                </label>
                {bgUrl || bgPreset ? (
                  <button
                    className="btn btn--outline btn--sm"
                    type="button"
                    disabled={bgBusy}
                    onClick={() => void chooseBackground(null)}
                  >
                    Remove
                  </button>
                ) : null}
              </div>

              <p className="field__note">
                The built-in backgrounds are drawn rather than photographed, so they cost
                nothing to load and stay sharp on any display. Upload your own for a brand
                photograph or a studio backdrop.
              </p>
            </Fragment>
          ) : tab === 1 ? (
            <Fragment key="color">
              {/* The reference product's set, near enough: white and black at the ends, eight in between
                  that cover the requests. A grid of ten beats a colour wheel for the job,
                  which is almost always "something plain and out of the way". */}
              <div className="swatches">
                {BACKGROUND_COLORS.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    title={hex}
                    aria-label={hex}
                    className={`swatch${draft?.backgroundColor?.toLowerCase() === hex ? " is-active" : ""}`}
                    style={{ background: hex }}
                    onClick={() => void chooseColour(hex)}
                  />
                ))}
              </div>

              <label className="field field--hex">
                <span className="hex__chip" style={{ background: draft?.backgroundColor ?? "#ffffff" }} />
                <input
                  type="text"
                  value={colourText}
                  spellCheck={false}
                  placeholder="#ffffff"
                  aria-label="Background colour, as hex"
                  onChange={(event) => setColourText(event.target.value)}
                  /* Committed on blur and on Enter, not per keystroke: a half-typed "#f"
                     is a valid three-digit colour and the stage would flash through it. */
                  onBlur={() => void chooseColour(colourText)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void chooseColour(colourText);
                  }}
                />
              </label>

              {bgError ? <p className="field__error">{bgError}</p> : null}
              <p className="field__note">
                A flat colour behind the book. Choosing one clears an image or a built-in
                background — the stage shows one thing at a time.
              </p>
            </Fragment>
          ) : (
            <Fragment key="style">
              {/* Only meaningful for an uploaded picture: a flat colour has no size or
                  position, and blurring one changes nothing. */}
              {bgUrl ? null : (
                <p className="field__warn">
                  These apply to an uploaded image. Upload one on the Image tab first.
                </p>
              )}
              <div className="pairs">
                <label className="field">
                  <span>Size</span>
                  <select
                    value={draft?.backgroundSize ?? "cover"}
                    disabled={!bgUrl}
                    onChange={(event) => apply({ backgroundSize: event.target.value as never })}
                  >
                    <option value="cover">Fill the stage</option>
                    <option value="contain">Fit the whole image</option>
                    <option value="tile">Tile</option>
                    <option value="stretch">Stretch</option>
                  </select>
                </label>
                <label className="field">
                  <span>Position</span>
                  <select
                    value={draft?.backgroundPosition ?? "center"}
                    disabled={!bgUrl}
                    onChange={(event) => apply({ backgroundPosition: event.target.value })}
                  >
                    {BACKGROUND_POSITIONS.map((position) => (
                      <option key={position} value={position}>
                        {position}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="pairs">
                <label className="field">
                  <span>Transparency</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    disabled={!bgUrl}
                    /* Shown as transparency and stored as opacity, because the label people
                       expect and the property CSS has are opposites. */
                    value={Math.round((1 - (draft?.backgroundOpacity ?? 1)) * 100)}
                    onChange={(event) =>
                      apply({ backgroundOpacity: 1 - Number(event.target.value) / 100 })
                    }
                  />
                </label>
                <label className="field">
                  <span>Blur</span>
                  <input
                    type="range"
                    min={0}
                    max={40}
                    step={1}
                    disabled={!bgUrl}
                    value={draft?.backgroundBlur ?? 0}
                    onChange={(event) => apply({ backgroundBlur: Number(event.target.value) })}
                  />
                </label>
              </div>

              <p className="field__note">
                Transparency and blur push a photograph behind the reading. A busy backdrop
                at full strength competes with the page.
              </p>
            </Fragment>
          )
        }
      </Row>

      <Row id="logo" icon="logo" label="Logo" hint={logoUrl ? "Set" : "None"}>
        <p className="field__note">
          Shown in the reader&rsquo;s header, beside the title. PNG with a
          transparent background works best.
        </p>
        {logoUrl ? (
          <span className="logo-preview">
            <img src={logoUrl} alt="This book&rsquo;s logo" />
          </span>
        ) : null}
        {logoError ? <p className="field__error">{logoError}</p> : null}
        {logoNote ? <p className="field__warn">{logoNote}</p> : null}
        <div className="row__actions">
          <label className={`btn btn--outline btn--sm${logoBusy ? " is-busy" : ""}`}>
            {logoBusy ? "Uploading…" : logoUrl ? "Replace" : "Choose an image"}
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              hidden
              disabled={logoBusy}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                // Cleared so choosing the same file twice fires a change again.
                event.target.value = "";
                if (file) void sendLogo(file);
              }}
            />
          </label>
          {logoUrl ? (
            <button
              className="btn btn--outline btn--sm"
              type="button"
              disabled={logoBusy}
              onClick={() => void sendLogo(null)}
            >
              Remove
            </button>
          ) : null}
        </div>
      </Row>

      <Row
        id="toc"
        icon="saved"
        label="Table of contents"
        hint={toc ? (toc.length > 0 ? String(toc.length) : "Empty") : undefined}
        wide
      >
        <p className="field__note">
          Shown in the reader&rsquo;s Contents panel. Most PDFs arrive without one, in
          which case this is the only way it ever gets filled.
        </p>

        {!toc ? (
          <p className="field__note">Loading…</p>
        ) : (
          <>
            <div className="toclist">
              {toc.map((entry, index) => (
                <div className="tocrow" key={index}>
                  <input
                    type="text"
                    className="tocrow__title"
                    value={entry.title}
                    placeholder="Chapter name"
                    onChange={(event) => {
                      const next = [...toc];
                      next[index] = { ...entry, title: event.target.value };
                      setToc(next);
                      setTocDirty(true);
                    }}
                  />
                  <input
                    type="number"
                    className="tocrow__page"
                    min={1}
                    max={pageCount}
                    value={entry.page + 1}
                    aria-label="Page"
                    onChange={(event) => {
                      // One-based here because that is what the reader sees, zero-based
                      // in the manifest because that is what everything else uses.
                      const page = Number(event.target.value) - 1;
                      if (!Number.isInteger(page)) return;
                      const next = [...toc];
                      next[index] = {
                        ...entry,
                        page: Math.min(Math.max(page, 0), Math.max(pageCount - 1, 0)),
                      };
                      setToc(next);
                      setTocDirty(true);
                    }}
                  />
                  <button
                    type="button"
                    className="tocrow__act"
                    title="Move up"
                    aria-label="Move up"
                    disabled={index === 0}
                    onClick={() => {
                      const next = [...toc];
                      [next[index - 1], next[index]] = [next[index], next[index - 1]];
                      setToc(next);
                      setTocDirty(true);
                    }}
                  >
                    &uarr;
                  </button>
                  <button
                    type="button"
                    className="tocrow__act"
                    title="Move down"
                    aria-label="Move down"
                    disabled={index === toc.length - 1}
                    onClick={() => {
                      const next = [...toc];
                      [next[index + 1], next[index]] = [next[index], next[index + 1]];
                      setToc(next);
                      setTocDirty(true);
                    }}
                  >
                    &darr;
                  </button>
                  <button
                    type="button"
                    className="tocrow__act tocrow__act--remove"
                    title="Remove"
                    aria-label="Remove"
                    onClick={() => {
                      setToc(toc.filter((_, i) => i !== index));
                      setTocDirty(true);
                    }}
                  >
                    &times;
                  </button>
                </div>
              ))}
              {toc.length === 0 ? <p className="field__note">No entries yet.</p> : null}
            </div>

            {tocError ? <p className="field__error">{tocError}</p> : null}

            <div className="row__actions">
              <button
                type="button"
                className="btn btn--outline btn--sm"
                onClick={() => {
                  setToc([...toc, { title: "", page: 0 }]);
                  setTocDirty(true);
                }}
              >
                Add an entry
              </button>
              <button
                type="button"
                className={`btn btn--teal btn--sm${tocBusy ? " is-busy" : ""}`}
                disabled={tocBusy || !tocDirty}
                onClick={() => void saveToc()}
              >
                {tocBusy ? "Saving…" : "Save contents"}
              </button>
              {tocMeta.authored ? (
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  disabled={tocBusy}
                  onClick={() => void resetToc()}
                >
                  Use the PDF&rsquo;s own
                </button>
              ) : null}
            </div>
          </>
        )}
      </Row>

      <Row
        id="controls"
        icon="controls"
        label="Controls"
        title="Controls"
        tabs={["Show / Hide", "Navigation"]}
        wide
      >
        {(tab) => (
          <>
            <div className="toggles toggles--grid">
              {(
                Object.keys(tab === 0 ? SHOW_HIDE_LABELS : NAVIGATION_LABELS) as ControlName[]
              ).map((name) => {
                const on = OFF_BY_DEFAULT.has(name)
                  ? draft?.controls?.[name] === true
                  : draft?.controls?.[name] !== false;
                return (
                  <Switch
                    key={name}
                    label={CONTROL_LABELS[name]}
                    on={on}
                    onToggle={() =>
                      apply({ controls: { ...(draft?.controls ?? {}), [name]: !on } })
                    }
                  />
                );
              })}
            </div>
            {tab === 1 ? (
              <p className="field__note">
                First and last jump straight to the cover or the back page — worth having
                in a long catalogue, and two buttons of clutter in a short one.
              </p>
            ) : null}
          </>
        )}
      </Row>

      <Row id="audio" icon="audio" label="Background audio" hint={audioUrl ? "On" : "None"}>
        <p className="field__note">
          Music or narration for the whole book, looped. It never starts on its own
          — the reader gets a speaker button and decides. An MP3 under 12 MB.
        </p>
        {audioUrl ? (
          // A real player, so whoever set it can hear what readers will hear.
          <audio className="audio-preview" src={audioUrl} controls preload="none" />
        ) : null}
        {audioError ? <p className="field__error">{audioError}</p> : null}
        <div className="row__actions">
          <label className={`btn btn--outline btn--sm${audioBusy ? " is-busy" : ""}`}>
            {audioBusy ? "Uploading…" : audioUrl ? "Replace" : "Choose a file"}
            <input
              type="file"
              accept="audio/mpeg,audio/mp4,audio/ogg,audio/wav"
              hidden
              disabled={audioBusy}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                event.target.value = "";
                if (file) void setAudio(file);
              }}
            />
          </label>
          {audioUrl ? (
            <button
              className="btn btn--outline btn--sm"
              type="button"
              disabled={audioBusy}
              onClick={() => void setAudio(null)}
            >
              Remove
            </button>
          ) : null}
        </div>
      </Row>

      <Row id="type" icon="type" label="Typeface" hint={draft ? TYPE_LABELS[draft.typePair] : undefined}>
        <div className="stack">
          {(Object.keys(TYPE_LABELS) as TypePairName[]).map((pair) => (
            <button
              key={pair}
              type="button"
              className={`option${draft?.typePair === pair ? " is-active" : ""}`}
              onClick={() => apply({ typePair: pair })}
            >
              {TYPE_LABELS[pair]}
            </button>
          ))}
        </div>
        <label className="field">
          <span>Size · {Math.round((draft?.typeScale ?? 1) * 100)}%</span>
          <input
            type="range"
            min={80}
            max={130}
            step={2}
            value={Math.round((draft?.typeScale ?? 1) * 100)}
            onChange={(e) => apply({ typeScale: Number(e.target.value) / 100 })}
          />
        </label>
      </Row>

      <Row id="saved" icon="saved" label="Saved looks" hint={saved.length ? String(saved.length) : undefined}>
        <div className="stack">
          {saved.map((t) => (
            <button
              key={t.id}
              type="button"
              className="option"
              onClick={() => apply(t.theme as Partial<Draft>)}
            >
              {t.name}
            </button>
          ))}
          <div className="stack">
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                /*
                 * Type only. These used to carry a palette and an accent as well, and with
                 * those gone a preset sets the type pairing and its scale — so it is marked
                 * active by the pairing, and shows the pairing's name rather than three
                 * colour swatches for colours it no longer applies.
                 */
                className={`preset${draft?.typePair === preset.typePair ? " is-active" : ""}`}
                onClick={() =>
                  apply({ typePair: preset.typePair, typeScale: preset.typeScale })
                }
              >
                <span className="preset__name">{preset.name}</span>
                <span className="preset__note">{TYPE_LABELS[preset.typePair]}</span>
              </button>
            ))}
          </div>
          <button className="btn btn--outline btn--sm" type="button" onClick={saveTemplate}>
            Save current as a look
          </button>
        </div>
      </Row>



      <p className="side__group">Share</p>

      <Row id="link" icon="link" label="Copy link" hint="Share">
        <code className="code">{pageUrl}</code>
        <button className="btn btn--ink btn--sm" type="button" onClick={() => void copy(pageUrl, "url")}>
          {copied === "url" ? "Copied" : "Copy link"}
        </button>
        <p className="field__note">How it unfurls when pasted:</p>
        <img className="card-preview" src={`/og/${slug}.png`} alt="" />
      </Row>

      <Row id="qr" icon="qr" label="QR code" hint="SVG">
        <div className="qr-row">
          <span className="qr-plate">
            <img src={`/qr/${slug}.svg`} alt="QR code for this book" width={92} height={92} />
          </span>
          <div>
            <p className="field__note">Transparent SVG. Scales to any size for print.</p>
            <a className="btn btn--outline btn--sm" href={`/qr/${slug}.svg`} download>
              Download
            </a>
          </div>
        </div>
      </Row>

      <Row id="embed" icon="embed" label="Embed" hint="iframe">
        <code className="code">{snippet}</code>
        <button className="btn btn--ink btn--sm" type="button" onClick={() => void copy(snippet, "embed")}>
          {copied === "embed" ? "Copied" : "Copy embed code"}
        </button>
      </Row>

      <div className="side__head">
        <p className="side__group">Interactions</p>
        <button
          type="button"
          className={`side__mode${placing ? " is-on" : ""}`}
          aria-pressed={placing}
          onClick={() => setPlacing(!placing)}
        >
          {placing ? "Done" : "Edit mode"}
        </button>
      </div>

      {/*
        Each of these turns on placing mode with its kind chosen. There is no dialog:
        the next thing to do is drag a rectangle on the page, and a dialog over the book
        would be covering the very thing being pointed at.
      */}
      {KINDS.map(([kind, icon, label]) => (
        <div className={`row${placing && placingKind === kind ? " is-open" : ""}`} key={kind}>
          <button
            type="button"
            className="row__head"
            onClick={() => {
              setPlacingKind(kind);
              setPlacing(true);
              setOpen(null);
            }}
          >
            <span className="row__icon">
              <Icon name={icon} />
            </span>
            <span className="row__label">{label}</span>
            <span className="row__chev" aria-hidden="true">
              ›
            </span>
          </button>
        </div>
      ))}

      <p className="side__group">Settings</p>

      <Row id="replace" icon="swap" label="Replace PDF" hint="Same link">
        <p className="field__note">
          Send a corrected file and this book re-renders in place. The link, the QR
          code, the title, the look and the reader numbers all stay — only the pages
          change.
        </p>
        {swapError ? <p className="field__error">{swapError}</p> : null}
        <div className="row__actions">
          <label className={`btn btn--outline btn--sm${swapBusy ? " is-busy" : ""}`}>
            {swapBusy ? "Uploading…" : "Choose a PDF"}
            <input
              type="file"
              accept="application/pdf"
              hidden
              disabled={swapBusy}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                event.target.value = "";
                if (file) void replacePdf(file);
              }}
            />
          </label>
        </div>
      </Row>

      <Row
        id="password"
        icon="lock"
        label="Password"
        hint={locked ? "On" : "Off"}
      >
        {locked ? (
          <>
            <p className="field__note">
              Readers must enter a password before this book opens. Its link still
              works — it asks for the password first.
            </p>
            <div className="row__actions">
              <button
                className="btn btn--outline btn--sm"
                type="button"
                disabled={lockBusy}
                onClick={() => void setLock(null)}
              >
                {lockBusy ? "Removing…" : "Remove password"}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="field__note">
              One shared password for everyone you send the link to. Anyone without
              it sees a locked screen instead of the book.
            </p>
            <label className="field">
              <span>New password</span>
              <input
                type="password"
                value={lockDraft}
                autoComplete="new-password"
                placeholder="At least 4 characters"
                onChange={(event) => {
                  setLockDraft(event.target.value);
                  setLockError(null);
                }}
              />
            </label>
            {lockError ? <p className="field__error">{lockError}</p> : null}
            <div className="row__actions">
              <button
                className="btn btn--go btn--sm"
                type="button"
                disabled={lockBusy || lockDraft.trim().length < 4}
                onClick={() => void setLock(lockDraft)}
              >
                {lockBusy ? "Saving…" : "Turn on password"}
              </button>
            </div>
          </>
        )}
      </Row>

      <Row
        id="leads"
        icon="mail"
        label="Ask for an email"
        hint={
          gate
            ? gate.mode === "off"
              ? "Off"
              : `${collected?.length ?? 0} collected`
            : undefined
        }
      >
        {/* Said once, plainly, where the person turning it on will read it. */}
        <p className="field__note">
          Readers give an email address before the document opens. It is a request,
          not a lock — the pages are on public URLs, so this asks politely rather
          than preventing anything.
        </p>

        {gate && gate.mode !== "off" ? (
          <>
            <label className="field">
              <span>When to ask</span>
              <select
                value={gate.mode}
                onChange={(event) => void saveGate({ mode: event.target.value as LeadGate["mode"] })}
              >
                <option value="before">Before the book opens</option>
                <option value="after">After a few pages</option>
              </select>
            </label>
            {gate.mode === "after" ? (
              <label className="field">
                <span>Pages they can read first</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={gate.afterPages ?? 3}
                  onChange={(event) =>
                    setGate({ ...gate, afterPages: Number(event.target.value) })
                  }
                  onBlur={() => void saveGate({ afterPages: gate.afterPages })}
                />
              </label>
            ) : null}
            <label className="field">
              <span>Headline</span>
              <input
                type="text"
                value={gate.headline ?? ""}
                placeholder={draft?.title || "Read this document"}
                onChange={(event) => setGate({ ...gate, headline: event.target.value })}
                onBlur={() => void saveGate({ headline: gate.headline })}
              />
            </label>
            <label className="field">
              <span>Note under it</span>
              <input
                type="text"
                value={gate.note ?? ""}
                placeholder="Enter your email address and the document will open."
                onChange={(event) => setGate({ ...gate, note: event.target.value })}
                onBlur={() => void saveGate({ note: gate.note })}
              />
            </label>
            <label className="toggle-line">
              <input
                type="checkbox"
                checked={gate.askName}
                onChange={(event) => void saveGate({ askName: event.target.checked })}
              />
              <span>Ask for a name too</span>
            </label>

            {collected && collected.length > 0 ? (
              <>
                <p className="field__note">
                  {collected.length} {collected.length === 1 ? "address" : "addresses"} so far.
                </p>
                <ul className="leads">
                  {collected.slice(0, 8).map((lead) => (
                    <li key={lead.email}>
                      <b>{lead.email}</b>
                      <span>{lead.name ?? "—"}</span>
                    </li>
                  ))}
                </ul>
                <div className="row__actions">
                  <a
                    className="btn btn--outline btn--sm"
                    href={`/api/books/${slug}/leads?format=csv`}
                    download
                  >
                    Download CSV
                  </a>
                  <button
                    className="btn btn--outline btn--sm"
                    type="button"
                    disabled={gateBusy}
                    onClick={() => {
                      void fetch(`/api/books/${slug}/leads`, { method: "DELETE" }).then(() =>
                        setCollected([]),
                      );
                    }}
                  >
                    Delete them all
                  </button>
                </div>
              </>
            ) : (
              <p className="field__note">No addresses yet.</p>
            )}

            <div className="row__actions">
              <button
                className="btn btn--outline btn--sm"
                type="button"
                disabled={gateBusy}
                onClick={() => void saveGate({ mode: "off" })}
              >
                Stop asking
              </button>
            </div>
          </>
        ) : (
          <div className="row__actions">
            <button
              className="btn btn--teal btn--sm"
              type="button"
              disabled={gateBusy || !gate}
              onClick={() => void saveGate({ mode: "after" })}
            >
              {gateBusy ? "Saving…" : "Ask after a few pages"}
            </button>
            <button
              className="btn btn--outline btn--sm"
              type="button"
              disabled={gateBusy || !gate}
              onClick={() => void saveGate({ mode: "before" })}
            >
              Ask at the door
            </button>
          </div>
        )}
      </Row>

      <Row id="copy" icon="copy" label="Copy flipbook" hint="New link">
        <p className="field__note">
          Makes a second book from this one — same pages, same look, same overlays, on
          its own link. Useful for a seasonal edition, or for trying a different design
          without touching the one you have shared.
        </p>
        <p className="field__note">
          The copy starts with no reader numbers of its own, and nothing you change in
          it affects this book.
        </p>
        {copyError ? <p className="field__error">{copyError}</p> : null}
        <div className="row__actions">
          <button
            className={`btn btn--teal btn--sm${copyBusy ? " is-busy" : ""}`}
            type="button"
            disabled={copyBusy}
            onClick={() => void copyBook()}
          >
            {copyBusy ? "Copying…" : "Make a copy"}
          </button>
        </div>
      </Row>

      <p className="side__group">Readers</p>

      <Row
        id="stats"
        icon="stats"
        label="Insights"
        hint={stats ? `${stats.totals.sessions} readers` : undefined}
      >
        {!stats ? (
          <p className="field__note">Loading…</p>
        ) : stats.totals.sessions === 0 ? (
          <p className="field__note">
            No reads yet. Numbers appear as soon as someone opens the link.
          </p>
        ) : (
          <>
            <div className="figures">
              <div>
                <b>{stats.totals.sessions}</b>
                <span>readers</span>
              </div>
              <div>
                <b>{duration(stats.totals.readingMs)}</b>
                <span>reading</span>
              </div>
              <div>
                <b>{Math.round(stats.completion.rate * 100)}%</b>
                <span>reached the end</span>
              </div>
              <div>
                <b>{Math.round(stats.completion.dropOffAfterFirstPage * 100)}%</b>
                <span>left on page one</span>
              </div>
            </div>
            <p className="field__note">Where they got to</p>
            <div className="strip" role="img" aria-label="Readers per page">
              {Array.from({ length: stats.pageCount }, (_, i) => {
                const found = stats.pages.find((p) => p.page === i);
                return (
                  <i
                    key={i}
                    style={{ height: `${(found ? Math.max(0.08, found.sessions / peak) : 0) * 100}%` }}
                    title={`Page ${i + 1} · ${found?.sessions ?? 0} readers`}
                  />
                );
              })}
            </div>
          </>
        )}
      </Row>
    </aside>
    </RowShell.Provider>
  );
}
