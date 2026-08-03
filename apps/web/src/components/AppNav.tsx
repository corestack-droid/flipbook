"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Logo } from "@/components/Logo";

/**
 * The application shell.
 *
 * Until now every tool in the product hid behind four floating pills over the
 * book, which made a fairly capable editor read as a bare viewer. A persistent
 * bar does one thing a slide-over cannot: it shows what the product *is* before
 * you click anything.
 *
 * Only destinations that exist appear here. A nav item that opens nothing is
 * worse than a missing one.
 */

const ICONS = {
  shelf: "M3 5h18M3 12h18M3 19h18",
  upload: "M12 19V5M5 12l7-7 7 7",
  edit: "M4 20h4l10-10a2.8 2.8 0 10-4-4L4 16v4z",
  stats: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  account: "M4 21v-1a6 6 0 0112 0v1M10 11a4 4 0 100-8 4 4 0 000 8",
} as const;

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export function AppNav({ slug }: { slug?: string }) {
  const path = usePathname();
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    void fetch("/api/auth/session")
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { email: string | null } | null) => setEmail(json?.email ?? null))
      .catch(() => {});
  }, []);

  // `Edit` and `Stats` only mean anything with a book in hand.
  const items: [keyof typeof ICONS, string, string][] = [
    ["shelf", "Shelf", "/shelf"],
    ["upload", "New flipbook", "/#upload"],
    ...(slug
      ? ([
          ["edit", "Edit", `/b/${slug}/edit`],
          ["stats", "Stats", `/b/${slug}/edit?panel=insights`],
        ] as [keyof typeof ICONS, string, string][])
      : []),
  ];

  return (
    <header className="app-nav">
      <Link className="app-nav__brand" href="/" aria-label="Quire">
        {/* The shell's bar is navy, so the mark drops its border here. */}
        <Logo size={30} variant="onNavy" wordmark={19} />
      </Link>

      <nav className="app-nav__items">
        {items.map(([icon, label, href]) => {
          // Both book destinations share a path, so `Edit` is the active one
          // unless the query says otherwise — `Stats` only differs by `?panel`.
          const active =
            href.startsWith("/b/") && path.startsWith("/b/")
              ? label === "Edit"
              : path === href.split("?")[0].split("#")[0];
          return (
            <Link key={label} className={`app-nav__item${active ? " is-on" : ""}`} href={href}>
              <Icon name={icon} />
              <span>{label}</span>
            </Link>
          );
        })}
      </nav>

      <div className="app-nav__end">
        {email ? (
          <span className="app-nav__who" title={email}>
            <Icon name="account" />
            <span>{email.split("@")[0]}</span>
          </span>
        ) : (
          <Link className="btn btn--ink btn--sm" href="/signin">
            Sign in
          </Link>
        )}
      </div>
    </header>
  );
}
