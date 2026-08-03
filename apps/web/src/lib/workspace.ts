/**
 * The pre-auth workspace id.
 *
 * Random, kept in localStorage, sent as a header. **Not authentication**, and
 * not pretending to be — it is the same posture the rest of the app already
 * has, where holding a slug is enough to re-theme a book. It answers "which
 * browser made this" so a shelf can exist before accounts do.
 *
 * When accounts land, `ownerId` takes over and everything made anonymously gets
 * claimed rather than orphaned (DESIGN_SPEC §"09–12 · Accounts").
 */

const KEY = "flipbook.workspace";
export const WORKSPACE_HEADER = "X-Flipbook-Workspace";

/** Browser only. Creates the id on first use. */
export function workspaceId(): string {
  let id = localStorage.getItem(KEY);
  if (!id) {
    id =
      globalThis.crypto?.randomUUID?.().replace(/-/g, "") ??
      `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem(KEY, id);
  }
  return id;
}

export function workspaceHeaders(extra?: HeadersInit): HeadersInit {
  return { ...extra, [WORKSPACE_HEADER]: workspaceId() };
}

/** Server side. Validates rather than trusts — this arrives from the client. */
export function workspaceFrom(request: Request): string | null {
  const raw = request.headers.get(WORKSPACE_HEADER);
  return raw && /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null;
}
