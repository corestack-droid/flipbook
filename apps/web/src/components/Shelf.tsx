"use client";

import Link from "next/link";
import { Logo } from "@/components/Logo";
import { useEffect, useMemo, useState } from "react";
import { PALETTES, PRESETS } from "@flipbook/core";
import { workspaceHeaders } from "@/lib/workspace";

/**
 * The dashboard.
 *
 * Every book this browser made, or this account owns — the API does the scoping
 * and this never sees anyone else's.
 *
 * Built as a working surface rather than a gallery, because that is what it is
 * for: the toolbar carries search, sort and a view switch, and every book has the
 * actions you would otherwise have to open it to reach. Before this, the only
 * thing you could do to a book from here was open its editor, and the only way
 * one ever left the system was by expiring.
 *
 * States are carried by the word, with colour only as reinforcement — a row that
 * reads correctly in greyscale reads correctly for the 8% of men who will not see
 * the difference between two mid-tone chips.
 */

interface Claimable {
  slug: string;
  title: string;
  pageCount: number;
}

interface ShelfBook {
  slug: string;
  title: string;
  pageCount: number;
  status: string;
  palette: string | null;
  reads: number;
  protected: boolean;
  cover: string | null;
  createdAt: string;
}

type Filter = "all" | "live" | "draft" | "protected";
type Sort = "newest" | "oldest" | "name" | "reads";
type View = "grid" | "list";

/** `ready` is Live; anything still working or failed is a Draft. */
const stateOf = (book: ShelfBook): "Live" | "Draft" =>
  book.status === "ready" ? "Live" : "Draft";

const presetName = (palette: string | null): string => {
  if (!palette) return "Default";
  const preset = PRESETS.find((p) => p.palette === palette);
  return preset?.name ?? (palette in PALETTES ? palette : "Default");
};

/** `2 August 2026`. Absolute, not "3 days ago" — this is a filing system. */
const dateOf = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
};

const ICONS = {
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  list: "M4 6h16M4 12h16M4 18h16",
  search: "M11 18a7 7 0 100-14 7 7 0 000 14zM16.5 16.5L21 21",
  open: "M14 4h6v6M20 4l-8 8M18 14v5a1 1 0 01-1 1H6a1 1 0 01-1-1V7a1 1 0 011-1h5",
  edit: "M4 20h4l10-10a2.8 2.8 0 10-4-4L4 16v4z",
  link: "M9 15l6-6M11 6l1-1a4 4 0 116 6l-1 1M13 18l-1 1a4 4 0 11-6-6l1-1",
  qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z",
  trash: "M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13",
  lock: "M4.5 10.5h15v10h-15zM8 10.5V7.5a4 4 0 018 0v3",
  stats: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  more: "M12 6.5h.01M12 12h.01M12 17.5h.01",
  copy: "M9 9h11v11H9zM15 9V4H4v11h5",
  tick: "M5 13l4 4L19 7",
} as const;

function Icon({ name, width = 1.8 }: { name: keyof typeof ICONS; width?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export function Shelf() {
  const [books, setBooks] = useState<ShelfBook[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("newest");
  const [view, setView] = useState<View>("grid");
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [email, setEmail] = useState<string | null>(null);
  const [claimable, setClaimable] = useState<Claimable[]>([]);
  const [claiming, setClaiming] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  const load = () => {
    void fetch("/api/books", { headers: workspaceHeaders() })
      .then((r) => (r.ok ? r.json() : { books: [] }))
      .then((json: { books: ShelfBook[] }) => setBooks(json.books ?? []))
      .catch(() => setBooks([]));
    void fetch("/api/claim", { headers: workspaceHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { email: string | null; claimable: Claimable[] } | null) => {
        if (!json) return;
        setEmail(json.email);
        setClaimable(json.claimable ?? []);
      })
      .catch(() => {});
  };

  useEffect(load, []);

  // An open menu closes on a click elsewhere and on Escape. Without both, a menu
  // opened by mistake can only be dismissed by opening another one.
  useEffect(() => {
    if (!menu) return;
    const away = (event: MouseEvent) => {
      if (!(event.target as HTMLElement).closest(".tile__menu, .tile__more")) {
        setMenu(null);
        setConfirming(null);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
        setConfirming(null);
      }
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);

  const claim = async () => {
    setClaiming(true);
    try {
      const response = await fetch("/api/claim", {
        method: "POST",
        headers: workspaceHeaders(),
      });
      if (response.ok) {
        setClaimable([]);
        load();
      }
    } finally {
      setClaiming(false);
    }
  };

  const copy = async (slug: string) => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/b/${slug}`);
      setCopied(slug);
      setTimeout(() => setCopied(null), 1600);
    } catch {
      /* The clipboard refused; the link is also a row in the editor. */
    }
  };

  const duplicate = async (slug: string) => {
    setBusy(slug);
    try {
      const response = await fetch(`/api/books/${slug}/duplicate`, { method: "POST" });
      if (response.ok) load();
    } finally {
      setBusy(null);
      setMenu(null);
    }
  };

  const toggle = (slug: string) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });

  /**
   * Delete everything selected.
   *
   * Sequentially, not with `Promise.all`. Each one deletes a storage prefix and a
   * row; firing twenty at once at a free-tier database to save a second of wall
   * clock is a poor trade.
   */
  const removePicked = async () => {
    setBusy("bulk");
    try {
      for (const slug of picked) {
        await fetch(`/api/books/${slug}`, { method: "DELETE" }).catch(() => {});
      }
      setPicked(new Set());
      setConfirming(null);
      load();
    } finally {
      setBusy(null);
    }
  };

  /** Two presses, because there is no undo and nothing to restore from. */
  const remove = async (slug: string) => {
    setBusy(slug);
    try {
      const response = await fetch(`/api/books/${slug}`, { method: "DELETE" });
      if (response.ok) {
        setBooks((current) => (current ?? []).filter((b) => b.slug !== slug));
      }
    } finally {
      setBusy(null);
      setMenu(null);
      setConfirming(null);
    }
  };

  const all = books ?? [];
  const counts: Record<Filter, number> = {
    all: all.length,
    live: all.filter((b) => stateOf(b) === "Live").length,
    draft: all.filter((b) => stateOf(b) === "Draft").length,
    protected: all.filter((b) => b.protected).length,
  };

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matched = all.filter((book) => {
      if (filter === "live" && stateOf(book) !== "Live") return false;
      if (filter === "draft" && stateOf(book) !== "Draft") return false;
      if (filter === "protected" && !book.protected) return false;
      return !needle || book.title.toLowerCase().includes(needle);
    });

    // A copy: `sort` mutates in place, and this array is the one React renders.
    return [...matched].sort((a, b) => {
      switch (sort) {
        case "oldest":
          return a.createdAt.localeCompare(b.createdAt);
        case "name":
          return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        case "reads":
          return b.reads - a.reads;
        default:
          return b.createdAt.localeCompare(a.createdAt);
      }
    });
  }, [all, filter, sort, query]);

  const actions = (book: ShelfBook) => (
    <div className="tile__menu" role="menu">
      <Link className="tile__action" role="menuitem" href={`/b/${book.slug}/edit`}>
        <Icon name="edit" />
        Editor
      </Link>
      <Link className="tile__action" role="menuitem" href={`/b/${book.slug}`}>
        <Icon name="open" />
        Open as a reader
      </Link>
      <button
        className="tile__action"
        role="menuitem"
        type="button"
        onClick={() => void copy(book.slug)}
      >
        <Icon name="link" />
        {copied === book.slug ? "Copied" : "Copy link"}
      </button>
      <button
        className="tile__action"
        role="menuitem"
        type="button"
        disabled={busy === book.slug}
        onClick={() => void duplicate(book.slug)}
      >
        <Icon name="copy" />
        {busy === book.slug ? "Copying…" : "Duplicate"}
      </button>
      <a className="tile__action" role="menuitem" href={`/qr/${book.slug}.svg`} download>
        <Icon name="qr" />
        QR code
      </a>
      <Link className="tile__action" role="menuitem" href={`/b/${book.slug}/edit?panel=insights`}>
        <Icon name="stats" />
        Insights
      </Link>

      {confirming === book.slug ? (
        <button
          className="tile__action tile__action--danger"
          role="menuitem"
          type="button"
          disabled={busy === book.slug}
          onClick={() => void remove(book.slug)}
        >
          <Icon name="trash" />
          {busy === book.slug ? "Deleting…" : "Delete for good"}
        </button>
      ) : (
        <button
          className="tile__action tile__action--danger"
          role="menuitem"
          type="button"
          onClick={() => setConfirming(book.slug)}
        >
          <Icon name="trash" />
          Delete
        </button>
      )}
    </div>
  );

  /**
   * One pill per tile, not two.
   *
   * A protected book used to carry both "Protected" and "Live", which pushed a
   * second row into that one card and left its divider sitting lower than every
   * other card in the shelf. It was also redundant: a book cannot be protected
   * without being published, so "Live" said nothing the lock had not already said.
   *
   * Draft wins over both, because "this is still rendering" is the more useful thing
   * to know about a card than how it will be gated once it finishes.
   */
  const badges = (book: ShelfBook) => {
    const state = stateOf(book);
    if (state === "Live" && book.protected) {
      return (
        <span className="tile__state tile__state--locked">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            aria-hidden="true"
          >
            <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
            <path d="M8 10.5V7.5a4 4 0 018 0v3" />
          </svg>
          Protected
        </span>
      );
    }
    return <span className={`tile__state tile__state--${state.toLowerCase()}`}>{state}</span>;
  };

  return (
    <main className="page shelf-page">
      <header className="shelf-head">
        <div className="shelf-head__brand">
          <Link href="/" aria-label="Quire">
            <Logo size={32} wordmark={20} />
          </Link>
          <span className="shelf-head__label">Dashboard</span>
        </div>
        {email ? (
          <span className="shelf-head__label">{email}</span>
        ) : (
          <Link className="shelf-head__signin" href="/signin">
            Sign in
          </Link>
        )}
      </header>

      {/*
        Nothing merges silently. The claim is always an explicit choice, because
        signing in on a machine that is not yours must not hand your shelf over
        — or hand you someone else's (DESIGN_SPEC §"09–12").
      */}
      {email && claimable.length > 0 && !dismissed ? (
        <section className="claim">
          <h2>
            {claimable.length === 1
              ? "One book on this browser isn't in your account"
              : `${claimable.length} books on this browser aren't in your account`}
          </h2>
          <p>
            Claim them and they move to <b>{email}</b> — they&rsquo;ll follow you
            to any browser, only you can edit them, and they stop expiring.
          </p>
          <p className="claim__caveat">
            Anyone already holding a share link keeps reading. Claiming takes
            away their ability to <b>change</b> a book, not to see it. Revoking a
            link is a separate thing, on the book itself.
          </p>
          <ul className="claim__list">
            {claimable.map((book) => (
              <li key={book.slug}>
                <span>{book.title}</span>
                <span>{book.pageCount} pages</span>
              </li>
            ))}
          </ul>
          <div className="claim__actions">
            <button className="btn btn--ink" type="button" onClick={claim} disabled={claiming}>
              {claiming
                ? "Claiming…"
                : claimable.length === 1
                  ? "Claim it"
                  : `Claim all ${claimable.length}`}
            </button>
            <button className="btn btn--outline" type="button" onClick={() => setDismissed(true)}>
              Not now
            </button>
          </div>
          <p className="claim__caveat">
            Left unclaimed, these stay tied to this browser. Clearing site data
            loses them.
          </p>
        </section>
      ) : null}

      <div className="dash-bar">
        <div className="dash-bar__group" role="group" aria-label="View">
          {(
            [
              ["grid", "Grid"],
              ["list", "List"],
            ] as [View, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`dash-bar__icon${view === id ? " is-on" : ""}`}
              aria-pressed={view === id}
              title={label}
              onClick={() => setView(id)}
            >
              <Icon name={id} />
            </button>
          ))}
        </div>

        <label className="dash-bar__search">
          <Icon name="search" />
          <input
            type="search"
            value={query}
            placeholder="Search by title"
            aria-label="Search by title"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <div className="dash-bar__filters">
          {(
            [
              ["all", "All"],
              ["live", "Live"],
              ["draft", "Draft"],
              ["protected", "Protected"],
            ] as [Filter, string][]
          ).map(([id, label]) =>
            // The Protected filter appears only once something is protected.
            id === "protected" && counts.protected === 0 ? null : (
              <button
                key={id}
                type="button"
                className={`chip${filter === id ? " is-on" : ""}`}
                onClick={() => setFilter(id)}
              >
                {label} {counts[id]}
              </button>
            ),
          )}
        </div>

        <label className="dash-bar__sort">
          <span>Sort</span>
          <select value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="name">Title A–Z</option>
            <option value="reads">Most read</option>
          </select>
        </label>

        <Link className="btn btn--teal btn--sm dash-bar__new" href="/#upload">
          New flipbook
        </Link>
      </div>

      {/* Only present when something is selected — a permanently visible bulk bar
          is a row of disabled buttons taking up space for nothing. */}
      {picked.size > 0 ? (
        <div className="dash-picked">
          <b>
            {picked.size} selected
          </b>
          {confirming === "bulk" ? (
            <button
              className="btn btn--sm btn--danger"
              type="button"
              disabled={busy === "bulk"}
              onClick={() => void removePicked()}
            >
              {busy === "bulk"
                ? "Deleting…"
                : `Delete ${picked.size} for good — this cannot be undone`}
            </button>
          ) : (
            <button
              className="btn btn--sm btn--danger"
              type="button"
              onClick={() => setConfirming("bulk")}
            >
              Delete selected
            </button>
          )}
          <button
            className="btn btn--outline btn--sm"
            type="button"
            onClick={() => {
              setPicked(new Set());
              setConfirming(null);
            }}
          >
            Clear
          </button>
        </div>
      ) : null}

      {books === null ? (
        <p className="shelf-empty">Loading…</p>
      ) : (
        <div className={view === "grid" ? "shelf-grid" : "shelf-list"}>
          {shown.map((book) => (
            <div
              className={`tile${menu === book.slug ? " is-menu" : ""}${
                picked.has(book.slug) ? " is-picked" : ""
              }`}
              key={book.slug}
            >
              <button
                className="tile__pick"
                type="button"
                role="checkbox"
                aria-checked={picked.has(book.slug)}
                aria-label={`Select ${book.title}`}
                onClick={() => toggle(book.slug)}
              >
                {picked.has(book.slug) ? <Icon name="tick" width={3} /> : null}
              </button>
              {/* The tile is the link; the menu button sits above it in the stack. */}
              <Link className="tile__hit" href={`/b/${book.slug}/edit`}>
                <span className="tile__cover">
                  {book.cover ? (
                    <img className="tile__thumb" src={book.cover} alt="" loading="lazy" />
                  ) : (
                    <span className="tile__plate">
                      {/* A locked book has no cover here on purpose: its assets sit
                          behind the unlock gate, so the image would answer 401 and
                          render as broken. */}
                      {book.protected ? <Icon name="lock" width={1.6} /> : stateOf(book)}
                    </span>
                  )}
                </span>
                <span className="tile__body">
                  <span className="tile__date">{dateOf(book.createdAt)}</span>
                  <span className="tile__title">{book.title}</span>
                  <span className="tile__row">
                    <span className="tile__preset">
                      {book.pageCount} {book.pageCount === 1 ? "page" : "pages"} ·{" "}
                      {presetName(book.palette)}
                    </span>
                    {badges(book)}
                  </span>
                  <span className="tile__reads">
                    {book.reads === 0
                      ? "Never opened"
                      : `${book.reads} ${book.reads === 1 ? "read" : "reads"}`}
                  </span>
                </span>
              </Link>

              <button
                className="tile__more"
                type="button"
                aria-label={`Actions for ${book.title}`}
                aria-expanded={menu === book.slug}
                onClick={() => {
                  setConfirming(null);
                  setMenu(menu === book.slug ? null : book.slug);
                }}
              >
                <Icon name="more" width={2.4} />
              </button>

              {menu === book.slug ? actions(book) : null}
            </div>
          ))}

          {/* Always last, always present — including on an empty shelf. */}
          <Link className="tile tile--add" href="/#upload">
            <span className="tile__plus" aria-hidden="true">
              +
            </span>
            <span className="tile__addLabel">Add a PDF</span>
          </Link>
        </div>
      )}

      {books !== null && all.length > 0 && shown.length === 0 ? (
        <p className="shelf-empty">
          Nothing matches {query ? <b>&ldquo;{query}&rdquo;</b> : "that filter"}.
        </p>
      ) : null}

      {books !== null && all.length === 0 ? (
        <p className="shelf-empty">
          Nothing on the shelf yet. Drop in a catalogue, a lookbook, a board pack
          — anything paginated.
          {email
            ? " Books you make while signed in belong to your account."
            : " Books made while signed out stay tied to this browser, so clearing site data loses them."}
        </p>
      ) : null}
    </main>
  );
}
