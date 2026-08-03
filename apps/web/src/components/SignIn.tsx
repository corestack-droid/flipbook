"use client";

import Link from "next/link";
import { Logo } from "@/components/Logo";
import { useState } from "react";

/**
 * Screens 09–10 — sign in, and the state that tells you to check your inbox.
 *
 * One field. No password anywhere: a catalogue tool does not earn a reset flow,
 * a strength meter, or breach liability (DESIGN_SPEC §"09–12 · Accounts").
 *
 * The response is identical whether or not the address has an account, so this
 * screen cannot be used to ask who does.
 */
export function SignIn() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devLink, setDevLink] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error ?? "Could not send the link.");
        return;
      }
      setDevLink(data.devLink ?? null);
      setSent(true);
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="page auth">
      <header className="auth__head">
        <Link className="auth__brand" href="/" aria-label="Quire">
          <Logo size={32} wordmark={20} />
        </Link>
      </header>

      <div className="auth__body">
        {sent ? (
          <>
            <h1>Check your email</h1>
            <p className="auth__lede">
              Sent to <b>{email}</b>. The link works once and expires in fifteen
              minutes.
            </p>
            <p className="auth__note">
              Nothing was created yet — the account exists once you follow the
              link.
            </p>
            <div className="auth__actions">
              <button
                className="btn btn--outline"
                type="button"
                onClick={() => {
                  setSent(false);
                  setDevLink(null);
                }}
              >
                Use a different address
              </button>
            </div>
            {/* Development only: the API withholds this in production, where a
                returned link would mean anyone could sign in as anyone. */}
            {devLink ? (
              <p className="auth__dev">
                No mail provider is wired yet.{" "}
                <a href={devLink}>Follow the link</a>
              </p>
            ) : null}
          </>
        ) : (
          <>
            <h1>Sign in</h1>
            <p className="auth__lede">
              We&rsquo;ll email you a link. No password to invent or forget.
            </p>
            <form className="auth__form" onSubmit={submit}>
              <label className="auth__label" htmlFor="email">
                Email
              </label>
              <input
                id="email"
                className="auth__input"
                type="email"
                autoComplete="email"
                required
                placeholder="you@studio.example"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              <button className="btn btn--ink" type="submit" disabled={busy}>
                {busy ? "Sending…" : "Send the link"}
              </button>
            </form>
            <p className="auth__note">
              Signing in for the first time makes the account. Books you already
              made on this browser will be waiting to be claimed.
            </p>
          </>
        )}
        {error ? <p className="error">{error}</p> : null}
      </div>
    </main>
  );
}
