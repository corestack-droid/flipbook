import {
  bigserial,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { LeadGate, OverlayMap, Theme, TocEntry } from "@flipbook/core";

export const bookStatus = pgEnum("book_status", [
  "pending",
  "processing",
  "ready",
  "failed",
]);

/**
 * A flipbook.
 *
 * `ownerId` is deliberately nullable: anonymous upload is the funnel (SPEC.md
 * §1.1), so a book exists before an account does and gets claimed later. Auth
 * drops in on top of this without reshaping the table.
 */
export const books = pgTable(
  "books",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Public short id — this is what appears in URLs and QR codes. */
    slug: text("slug").notNull().unique(),
    ownerId: uuid("owner_id"),
    /**
     * Pre-auth scope, matching `templates`. The browser that made the book
     * keeps it on the shelf; `ownerId` takes over when accounts land and the
     * book gets claimed rather than orphaned.
     */
    workspaceId: text("workspace_id"),
    /** Set on anonymous books; a claimed book has this cleared. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),

    title: text("title"),
    subtitle: text("subtitle"),
    /**
     * scrypt hash of a single shared read password, or null for an open book.
     *
     * Server-side only: it is also the key the unlock token is signed with, so
     * changing or clearing it invalidates every outstanding unlock. See
     * `apps/web/src/lib/protect.ts`.
     */
    passwordHash: text("password_hash"),
    filename: text("filename"),
    pageCount: integer("page_count"),
    theme: jsonb("theme").$type<Partial<Theme>>(),
    /**
     * Authored page overlays, keyed by page index.
     *
     * On the book rather than only in the manifest, and that is the whole point:
     * the manifest is rebuilt from the PDF on every render, so overlays kept only
     * there would be destroyed by replacing the document or retrying a failed
     * job. The worker merges these back in, exactly as it does with `theme`.
     */
    overlays: jsonb("overlays").$type<OverlayMap>(),
    /**
     * Ask for an email before the book opens.
     *
     * A jsonb rather than columns because it is one feature's worth of settings
     * that will grow — a headline, a note, later perhaps a delay in pages — and a
     * migration per adjustment is not worth it for something this self-contained.
     */
    /**
     * A contents list written by the owner, replacing the PDF's own outline.
     *
     * Here for the same reason as `overlays`: the manifest is rebuilt from the PDF on
     * every render, so a list kept only there would be destroyed by replacing the
     * document or retrying a failed job. Null means "use whatever the PDF says", which
     * is not the same as an empty list — an empty list is an owner deleting every entry.
     */
    toc: jsonb("toc").$type<TocEntry[]>(),
    leadGate: jsonb("lead_gate").$type<LeadGate>(),

    status: bookStatus("status").notNull().default("pending"),
    error: text("error"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("books_owner_idx").on(table.ownerId),
    index("books_workspace_idx").on(table.workspaceId),
    index("books_expires_idx").on(table.expiresAt),
  ],
);

/**
 * Render queue.
 *
 * Postgres is the queue — `FOR UPDATE SKIP LOCKED` gives safe concurrent
 * consumers without adding Redis to the stack. Swap in a broker later if
 * throughput ever justifies the extra moving part.
 */
export const renderJobs = pgTable(
  "render_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),

    status: bookStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** Pages completed, for the upload progress bar. */
    progress: integer("progress").notNull().default(0),
    total: integer("total"),
    error: text("error"),

    /** Claimed-at; used to reap jobs whose worker died mid-render. */
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    runAfter: timestamp("run_after", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("jobs_claim_idx").on(table.status, table.runAfter)],
);

/**
 * Reader events.
 *
 * SPEC.md §2 names the reference product's analytics as a weakness and the API
 * as the answer, so this is written to be queried from the start rather than
 * rendered into one dashboard.
 *
 * Deliberately thin. No IP, no user agent, no cookie: `sessionId` is a random
 * id minted in the tab and dropped when it closes, which is enough to separate
 * "one person read forty pages" from "forty people read one" and not enough to
 * follow anyone between books. That is the whole point — a flipbook embedded on
 * someone else's site must not turn into a tracker they did not ask for.
 */
export const bookEvents = pgTable(
  "book_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    /** Per-tab, per-session. Not stable across visits by design. */
    sessionId: text("session_id").notNull(),
    /** 0-based, matching the manifest. Null for a whole-book event. */
    page: integer("page"),
    kind: text("kind").notNull().$type<"open" | "page" | "close">(),
    /** Milliseconds spent on the page being left. Null on `open`. */
    dwellMs: integer("dwell_ms"),
    /** Host only, never the full URL — enough to know where readers come from. */
    referrer: text("referrer"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("events_book_idx").on(table.bookId, table.createdAt),
    index("events_session_idx").on(table.sessionId),
  ],
);

/**
 * A saved look — a named `Theme` with a stable id (SPEC.md §1.3).
 *
 * `ownerId` is nullable for the same reason `books.ownerId` is: accounts arrive
 * later and must not need a migration. Until they do, `workspaceId` is a random
 * id the browser keeps in localStorage — no more secure than the current model,
 * where anyone holding a slug can re-theme the book, and deliberately no less.
 * When auth lands, templates get claimed the same way books do.
 */
/**
 * An email a reader gave in exchange for opening a book.
 *
 * Separate from `bookEvents` on purpose, and the distinction is the point. Events
 * are deliberately anonymous — a per-tab id, no address, nothing that follows
 * anyone between books. This table is the opposite: a name and an address somebody
 * knowingly handed over. Mixing the two would quietly turn the analytics into
 * personal data.
 *
 * Which also means this is the one table in the schema holding anything personal,
 * so it stays as thin as the job allows: what they typed, when, and which book.
 */
export const leads = pgTable(
  "leads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    name: text("name"),
    email: text("email").notNull(),
    /** Host only, matching `bookEvents` — enough to know the channel, no more. */
    referrer: text("referrer"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("leads_book_idx").on(table.bookId, table.createdAt),
    // One row per address per book. A reader who returns after clearing cookies
    // should not appear twice in an export somebody is about to email.
    uniqueIndex("leads_book_email_idx").on(table.bookId, table.email),
  ],
);

export const templates = pgTable(
  "templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id"),
    /** Pre-auth scope. Replaced by `ownerId` once accounts exist. */
    workspaceId: text("workspace_id"),
    name: text("name").notNull(),
    theme: jsonb("theme").$type<Partial<Theme>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("templates_owner_idx").on(table.ownerId),
    index("templates_workspace_idx").on(table.workspaceId),
  ],
);

/**
 * An account.
 *
 * Email only — no password column, and that is a decision not an omission. A
 * catalogue tool does not earn a reset flow, a strength meter, or breach
 * liability (DESIGN_SPEC §"09–12 · Accounts"). SSO slots in beside the email
 * field later if it is ever wanted, not instead of it.
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Lowercased on the way in, so one person is one row. */
  email: text("email").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A magic link, good once.
 *
 * `usedAt` rather than a delete: a link that has already been followed should
 * say so, and a row that vanishes cannot tell the difference between "already
 * used" and "never existed".
 */
export const loginTokens = pgTable(
  "login_tokens",
  {
    token: text("token").primaryKey(),
    email: text("email").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("login_tokens_email_idx").on(table.email, table.createdAt)],
);

/** A signed-in browser. The cookie carries `token` and nothing else. */
export const sessions = pgTable(
  "sessions",
  {
    token: text("token").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * When this token was last replaced.
     *
     * Distinct from `createdAt`, which is when the *session* began: a session that
     * has been alive for a month may hold a token minted an hour ago. Rotation is
     * driven by this one.
     */
    rotatedAt: timestamp("rotated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("sessions_user_idx").on(table.userId)],
);

/**
 * Failed attempts at something guessable, counted across instances.
 *
 * A password and a lead form are both brakes that a per-process counter quietly
 * stops applying: run three instances and the ceiling is three times what it
 * says, which is precisely the configuration a deploy reaches for when it gets
 * busy. Rows are tiny, live for a minute, and are swept by the worker.
 *
 * `scope` keeps the two uses apart. Sharing one bucket meant eight lead-form
 * submissions locked out the password box on the same book from the same
 * address — two unrelated brakes wired to one pedal.
 */
export const attempts = pgTable(
  "attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    scope: text("scope").notNull(),
    /** Opaque, and deliberately so: currently `<slug>:<client ip>`. */
    key: text("key").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("attempts_scope_key_idx").on(table.scope, table.key, table.at)],
);

export type Book = typeof books.$inferSelect;
export type NewBook = typeof books.$inferInsert;
export type RenderJob = typeof renderJobs.$inferSelect;
export type BookEvent = typeof bookEvents.$inferSelect;
export type NewBookEvent = typeof bookEvents.$inferInsert;
export type Lead = typeof leads.$inferSelect;
export type Template = typeof templates.$inferSelect;
export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;
