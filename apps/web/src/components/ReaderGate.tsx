"use client";

import { useCallback, useRef, useState } from "react";
import type { LeadGate } from "@flipbook/core";
import { ViewerMount } from "@/components/ViewerMount";
import { LeadForm } from "@/components/LeadForm";

/**
 * The book, with the email form arriving partway through if it is set to.
 *
 * The `before` mode never reaches here — the server renders the form instead of the
 * book, which is simpler and cannot be skipped by turning JavaScript off. `after`
 * has to be decided in the browser, because it depends on how many pages this reader
 * has actually turned, and counting that server-side would mean a request per turn
 * for what is a marketing ask.
 *
 * The count is *distinct pages seen*, not turns. Flicking forward and back over the
 * same spread should not spend somebody's allowance, and it is the number of pages
 * they have genuinely read that makes the request reasonable.
 */
export function ReaderGate({
  slug,
  title,
  gate,
  afterPages,
  manifestUrl,
}: {
  slug: string;
  title: string | null;
  gate: LeadGate;
  /** Null when nothing should interrupt: mode is off, or they have already given one. */
  afterPages: number | null;
  manifestUrl: string;
}) {
  const [asking, setAsking] = useState(false);
  const seen = useRef<Set<number>>(new Set());

  const onPageView = useCallback(
    (page: number) => {
      if (afterPages === null) return;
      seen.current.add(page);
      // `>=` rather than `===`: a spread reports two pages at once, so an exact
      // comparison would step straight over the threshold and never fire.
      if (seen.current.size >= afterPages) setAsking(true);
    },
    [afterPages],
  );

  return (
    <>
      <div className="viewer">
        <ViewerMount
          manifestUrl={manifestUrl}
          slug={slug}
          chrome="full"
          onPageView={onPageView}
        />
      </div>

      {/*
        Over the book rather than in place of it. They have been reading; blanking
        the page they were on would feel like a punishment for turning it.
      */}
      {asking ? (
        <div className="gate-over">
          <LeadForm slug={slug} title={title} gate={gate} />
        </div>
      ) : null}
    </>
  );
}
