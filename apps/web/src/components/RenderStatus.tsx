"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Logo } from "@/components/Logo";

/**
 * A book that has not rendered, for the person who owns it.
 *
 * The reader route already says "still rendering" to whoever follows the link.
 * This is the other half, and it did not exist: the editor redirected away unless
 * a book was `ready`, so the only books with no owner-facing screen at all were
 * the ones that needed one — a failed render had no retry, and no way to replace
 * the file that failed.
 *
 * Polls while there is something to wait for, and stops the moment there is not.
 * A tab left open on a finished render should not keep asking.
 */

interface Status {
  status: string;
  error: string | null;
  progress: number;
  total: number | null;
  title: string | null;
}

export function RenderStatus({ slug, initialTitle }: { slug: string; initialTitle: string }) {
  const [state, setState] = useState<Status | null>(null);
  const [busy, setBusy] = useState<"retry" | "replace" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let live = true;

    const poll = async () => {
      try {
        const response = await fetch(`/api/books/${slug}`);
        const json = (await response.json()) as Status;
        if (!live) return;
        setState(json);
        // Ready means the page it belongs on is a different page.
        if (json.status === "ready") {
          location.href = `/b/${slug}/edit`;
          return;
        }
        // Nothing is going to change on its own once it has failed.
        if (json.status !== "failed") timer.current = setTimeout(poll, 1500);
      } catch {
        if (live) timer.current = setTimeout(poll, 4000);
      }
    };

    void poll();
    return () => {
      live = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [slug]);

  const retry = async () => {
    setBusy("retry");
    setError(null);
    try {
      const response = await fetch(`/api/books/${slug}/requeue`, { method: "POST" });
      if (!response.ok) {
        const json = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(json?.error ?? "Could not queue that again.");
        return;
      }
      location.reload();
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(null);
    }
  };

  const replace = async (file: File) => {
    setBusy("replace");
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch(`/api/books/${slug}/replace`, { method: "POST", body: form });
      if (!response.ok) {
        const json = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(json?.error ?? "That file could not be used.");
        return;
      }
      location.reload();
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(null);
    }
  };

  const failed = state?.status === "failed";
  const pct =
    state && state.total && state.total > 0
      ? Math.min(100, Math.round((state.progress / state.total) * 100))
      : null;

  return (
    <main className="lock">
      <div className="lock__card">
        <span className="lock__brand">
          <Logo size={28} wordmark={18} />
        </span>

        <h1>{state?.title ?? initialTitle ?? "Your flipbook"}</h1>

        {failed ? (
          <>
            <p>This document could not be rendered.</p>
            {/* The worker's own message. Most are specific enough to act on —
                a password-protected PDF, a corrupt file — and a generic
                "something went wrong" would throw that away. */}
            {state?.error ? <p className="field__note">{state.error}</p> : null}
          </>
        ) : (
          <>
            <p>
              Still rendering{pct !== null ? ` — ${pct}%` : ""}. This page updates on
              its own, and the share link works the moment it finishes.
            </p>
            <span className="bar" aria-hidden="true">
              <span className="bar__fill" style={{ width: `${pct ?? 8}%` }} />
            </span>
          </>
        )}

        {error ? <p className="lock__error">{error}</p> : null}

        <div className="row__actions">
          {failed ? (
            <button
              className="btn btn--teal btn--sm"
              type="button"
              disabled={busy !== null}
              onClick={() => void retry()}
            >
              {busy === "retry" ? "Queueing…" : "Try again"}
            </button>
          ) : null}

          <label className={`btn btn--outline btn--sm${busy ? " is-busy" : ""}`}>
            {busy === "replace" ? "Uploading…" : "Replace the PDF"}
            <input
              type="file"
              accept="application/pdf"
              hidden
              disabled={busy !== null}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                event.target.value = "";
                if (file) void replace(file);
              }}
            />
          </label>

          <Link className="btn btn--outline btn--sm" href="/shelf">
            Back to the dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
