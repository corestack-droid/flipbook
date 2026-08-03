"use client";

import { useEffect, useState } from "react";

/**
 * Reader analytics for one book.
 *
 * A thin client over `/api/books/[slug]/analytics` — the API is the product
 * (SPEC.md §2), this is one consumer of it. Which is why it fetches the same
 * public JSON anyone else would rather than reaching into the database.
 *
 * The per-page strip is the point. Totals tell you a book was opened; the strip
 * tells you which spread people stopped on, which is the only one of these
 * numbers that changes what you put on page three.
 */

interface Analytics {
  pageCount: number;
  window: { days: number };
  totals: { sessions: number; opens: number; pageViews: number; readingMs: number };
  completion: {
    completed: number;
    rate: number;
    averageFurthestPage: number;
    dropOffAfterFirstPage: number;
  };
  pages: { page: number; views: number; sessions: number; dwellMs: number }[];
  referrers: { host: string; sessions: number }[];
}

const pct = (value: number) => `${Math.round(value * 100)}%`;

function duration(ms: number): string {
  if (ms < 1000) return "0s";
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

export function Insights({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Analytics | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open || data) return;
    let cancelled = false;
    void fetch(`/api/books/${slug}/analytics`)
      .then((response) => (response.ok ? response.json() : Promise.reject()))
      .then((json: Analytics) => !cancelled && setData(json))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [open, data, slug]);

  if (!open) {
    return (
      <button className="ghost" type="button" onClick={() => setOpen(true)}>
        Insights
      </button>
    );
  }

  const peak = Math.max(1, ...(data?.pages ?? []).map((p) => p.sessions));

  return (
    <div className="insights">
      <div className="insights__head">
        <h3>Readers · last {data?.window.days ?? 30} days</h3>
        <button
          className="design__close"
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close insights"
        >
          ✕
        </button>
      </div>

      {failed ? <p className="insights__empty">Could not load analytics.</p> : null}
      {!data && !failed ? <p className="insights__empty">Loading…</p> : null}

      {data ? (
        data.totals.sessions === 0 ? (
          <p className="insights__empty">
            No reads yet. Numbers appear here as soon as someone opens the link.
          </p>
        ) : (
          <>
            <div className="insights__figures">
              <div>
                <b>{data.totals.sessions}</b>
                <span>readers</span>
              </div>
              <div>
                <b>{duration(data.totals.readingMs)}</b>
                <span>time reading</span>
              </div>
              <div>
                <b>{pct(data.completion.rate)}</b>
                <span>reached the end</span>
              </div>
              <div>
                <b>{pct(data.completion.dropOffAfterFirstPage)}</b>
                <span>left on page one</span>
              </div>
            </div>

            <section>
              <h4>Where they got to</h4>
              <div className="insights__strip" role="img" aria-label="Readers per page">
                {Array.from({ length: data.pageCount }, (_, index) => {
                  const found = data.pages.find((p) => p.page === index);
                  const height = found ? Math.max(0.08, found.sessions / peak) : 0;
                  return (
                    <i
                      key={index}
                      style={{ height: `${height * 100}%` }}
                      title={`Page ${index + 1} · ${found?.sessions ?? 0} readers`}
                    />
                  );
                })}
              </div>
              <p className="insights__scale">
                <span>Page 1</span>
                <span>Page {data.pageCount}</span>
              </p>
            </section>

            {data.referrers.length > 0 ? (
              <section>
                <h4>Coming from</h4>
                <ul className="insights__refs">
                  {data.referrers.slice(0, 5).map((ref) => (
                    <li key={ref.host}>
                      <span>{ref.host}</span>
                      <b>{ref.sessions}</b>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        )
      ) : null}
    </div>
  );
}
