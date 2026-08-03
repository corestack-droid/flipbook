"use client";

import { useState } from "react";
import { Logo } from "@/components/Logo";
import type { LeadGate } from "@flipbook/core";

/**
 * The form a reader sees before the book opens.
 *
 * Says who is asking and what happens to the address, because a bare pair of
 * fields in front of a document is a demand rather than a request. It also says
 * plainly that this is not a login — people are used to email boxes meaning an
 * account is being created, and one is not.
 *
 * There is no "skip". A gate with a way past it is not a gate, and offering one
 * would be pretending to ask while not really asking. If that is the trade the
 * owner wants, the honest form of it is turning the gate off.
 */
export function LeadForm({
  slug,
  title,
  gate,
}: {
  slug: string;
  title: string | null;
  gate: LeadGate;
}) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || email.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/books/${slug}/leads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, name: gate.askName ? name : undefined }),
      });
      if (response.ok) {
        location.reload();
        return;
      }
      const json = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(json?.error ?? "That did not work. Check the address and try again.");
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="lock">
      <form className="lock__card" onSubmit={submit}>
        <span className="lock__brand">
          <Logo size={28} wordmark={18} />
        </span>

        <h1>{gate.headline || title || "Read this document"}</h1>
        {/*
          The fallback copy depends on when it appears. Partway through, the document
          is already open and in view behind this card — telling somebody it "will
          open" would be describing something that already happened.
        */}
        <p>
          {gate.note ||
            (gate.mode === "after"
              ? "Enter your email address to carry on reading."
              : "Enter your email address and the document will open.")}
        </p>

        {gate.askName ? (
          <label className="lock__field">
            <span>Your name</span>
            <input
              type="text"
              name="name"
              value={name}
              autoComplete="name"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        ) : null}

        <label className="lock__field">
          <span>Email address</span>
          <input
            type="email"
            name="email"
            value={email}
            required
            autoFocus
            autoComplete="email"
            onChange={(event) => {
              setEmail(event.target.value);
              setError(null);
            }}
          />
        </label>

        {error ? (
          <p className="lock__error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="btn btn--teal" type="submit" disabled={busy || email.length === 0}>
          {busy
            ? gate.mode === "after"
              ? "Just a moment…"
              : "Opening…"
            : gate.mode === "after"
              ? "Carry on reading"
              : "Open the document"}
        </button>

        {/* What actually happens to it. Nobody reads a privacy policy, and this is
            the one sentence that matters: it goes to the person who made the book,
            and it is not an account here. */}
        <p className="lock__fine">
          Your address goes to whoever published this document. It does not create an
          account, and Quire will not email you.
        </p>
      </form>
    </main>
  );
}
