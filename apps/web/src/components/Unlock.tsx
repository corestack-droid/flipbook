"use client";

import { useState } from "react";
import { Logo } from "@/components/Logo";

/**
 * The door.
 *
 * Shown instead of the book, not over it: a blurred preview behind a password box
 * would leak the cover of a document whose owner asked for it to be private, and
 * the cover is often the part worth hiding.
 *
 * On success the page is reloaded rather than the viewer being mounted client
 * side. The server decides what URLs this reader may be handed, and reloading is
 * how it gets to make that decision with the cookie in hand.
 */
export function Unlock({ slug, title }: { slug: string; title: string | null }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/books/${slug}/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (response.ok) {
        location.reload();
        return;
      }
      const json = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(json?.error ?? "That password is not right.");
      setPassword("");
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="lock">
      <form className="lock__card" onSubmit={submit}>
        {/* Named, because a reader arriving from a pasted link at a bare password
            box has no way to tell what they have reached or whether to trust it. */}
        <span className="lock__brand">
          <Logo size={28} wordmark={18} />
        </span>

        <span className="lock__mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <rect x="4" y="10.5" width="16" height="10" rx="2.5" />
            <path d="M8 10.5V7.5a4 4 0 018 0v3" />
          </svg>
        </span>

        <h1>{title ?? "Protected document"}</h1>
        <p>This document is password protected. Enter the password to read it.</p>

        <label className="lock__field">
          <span>Password</span>
          <input
            type="password"
            name="password"
            value={password}
            autoFocus
            autoComplete="current-password"
            onChange={(event) => {
              setPassword(event.target.value);
              setError(null);
            }}
          />
        </label>

        {/* `role="alert"` so a screen reader hears a rejected attempt; without it
            the only feedback is visual and the form appears to do nothing. */}
        {error ? (
          <p className="lock__error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="btn btn--go" type="submit" disabled={busy || password.length === 0}>
          {busy ? "Checking…" : "Open"}
        </button>
      </form>
    </main>
  );
}
