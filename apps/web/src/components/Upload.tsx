"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { workspaceHeaders } from "@/lib/workspace";

type Phase =
  | { kind: "idle" }
  | { kind: "uploading" }
  | { kind: "rendering"; slug: string; progress: number; total: number | null }
  | { kind: "error"; message: string };

/**
 * Anonymous upload.
 *
 * Deliberately no sign-in: drop a PDF, get a link. Accounts come later, when
 * there is something worth keeping (SPEC.md §1.1).
 */
export function Upload() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => void (pollRef.current && clearTimeout(pollRef.current)), []);

  const poll = useCallback(
    (slug: string) => {
      const tick = async () => {
        try {
          const response = await fetch(`/api/books/${slug}`, { cache: "no-store" });
          const data = await response.json();

          if (data.status === "ready") {
            // Straight to the editor: somebody who has just uploaded a document
            // wants to choose how it looks, and the share link is one row away.
            router.push(`/b/${slug}/edit`);
            return;
          }
          if (data.status === "failed") {
            setPhase({ kind: "error", message: data.error ?? "Rendering failed." });
            return;
          }

          setPhase({
            kind: "rendering",
            slug,
            progress: data.progress ?? 0,
            total: data.total ?? null,
          });
          pollRef.current = setTimeout(tick, 900);
        } catch {
          pollRef.current = setTimeout(tick, 2000);
        }
      };
      void tick();
    },
    [router],
  );

  const upload = useCallback(
    async (file: File) => {
      setPhase({ kind: "uploading" });
      const body = new FormData();
      body.append("file", file);

      try {
        // The header is what puts the book on this browser's shelf.
        const response = await fetch("/api/books", {
          method: "POST",
          body,
          headers: workspaceHeaders(),
        });
        const data = await response.json();
        if (!response.ok) {
          setPhase({ kind: "error", message: data.error ?? "Upload failed." });
          return;
        }
        setPhase({ kind: "rendering", slug: data.slug, progress: 0, total: null });
        poll(data.slug);
      } catch {
        setPhase({ kind: "error", message: "Could not reach the server." });
      }
    },
    [poll],
  );

  const busy = phase.kind === "uploading" || phase.kind === "rendering";

  return (
    <>
      {/* Two layers, both carrying the corner polygon, the inner one a pixel
          smaller. A CSS border cannot turn a folded corner — clip-path cuts the
          border along with the box — so the hairline has to be a wrapper
          showing through (DESIGN_SPEC §"The dog-ear needs two layers"). */}
      <div className="drop-wrap">
        <div
          className={`drop${dragging ? " is-over" : ""}${busy ? " is-busy" : ""}`}
          onClick={() => !busy && inputRef.current?.click()}
          onDragOver={(event) => {
            event.preventDefault();
            if (!busy) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            const file = event.dataTransfer.files[0];
            if (file && !busy) void upload(file);
          }}
        >
          <input
            ref={inputRef}
            type="file"
            accept="application/pdf,.pdf"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void upload(file);
            }}
          />

          {phase.kind === "idle" || phase.kind === "error" ? (
            <>
              <p className="drop__title">Drop a PDF here</p>
              {/* A real button, not decoration — the surrounding div is
                  clickable too, so this stops propagation rather than letting
                  one click open the picker twice. */}
              <button
                className="btn btn--teal"
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  inputRef.current?.click();
                }}
              >
                Choose a PDF
              </button>
              <p className="drop__hint">Up to 128MB · no account needed</p>
            </>
          ) : null}

          {phase.kind === "uploading" ? <p className="drop__title">Uploading…</p> : null}

          {phase.kind === "rendering" ? (
            <>
              <p className="drop__title">
                {phase.total
                  ? `Rendering page ${phase.progress} of ${phase.total}`
                  : "Preparing…"}
              </p>
              <div className="bar">
                <div
                  className="bar__fill"
                  style={{
                    width: phase.total
                      ? `${Math.round((phase.progress / phase.total) * 100)}%`
                      : "8%",
                  }}
                />
              </div>
              <p className="drop__hint">This can take a minute for a long document</p>
            </>
          ) : null}
        </div>
      </div>

      {phase.kind === "error" ? <p className="error">{phase.message}</p> : null}
    </>
  );
}
