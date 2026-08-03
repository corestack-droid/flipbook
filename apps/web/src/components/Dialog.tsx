"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

/**
 * A centred dialog, the way the editor's panels are now opened.
 *
 * The sidebar used to expand each panel in place, which meant the thing being edited
 * was pushed down the column while you edited it, and a long panel scrolled the
 * sidebar rather than staying put. A dialog keeps the book fully visible behind it and
 * gives every panel the same frame: a title, a way out, and a footer that does not
 * move as the content changes.
 *
 * Tabs are managed here rather than by each caller, so a panel with several facets
 * declares the facets and gets the switching for free.
 */
export function Dialog({
  title,
  tabs,
  onClose,
  footer,
  wide,
  children,
}: {
  title: string;
  /** Tab labels. With none, `children` is rendered as a single pane. */
  tabs?: string[];
  onClose: () => void;
  /** Extra controls beside Close — a Save, usually. */
  footer?: React.ReactNode;
  /** For panels holding a grid rather than a form. */
  wide?: boolean;
  children: React.ReactNode | ((tab: number) => React.ReactNode);
}) {
  const [tab, setTab] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const heading = useId();
  /**
   * Whatever had focus when this opened.
   *
   * Restored on the way out, so closing a dialog with the keyboard puts the caret
   * back on the row that opened it rather than at the top of the document.
   */
  const returnTo = useRef<Element | null>(null);

  useEffect(() => {
    returnTo.current = document.activeElement;
    // The panel itself, not the first control: focusing a text field would scroll a
    // long panel to the middle before anybody has read the top of it.
    panel.current?.focus();
    return () => {
      if (returnTo.current instanceof HTMLElement) returnTo.current.focus();
    };
  }, []);

  // The page behind must not scroll while a dialog is over it — on a trackpad it is
  // very easy to scroll the document instead of the panel.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;

      // Keep Tab inside the dialog. Without this the next stop after the last control
      // is the sidebar behind, which is both confusing and unreachable by sight.
      const focusable = panel.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable || focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [onClose],
  );

  const body = typeof children === "function" ? children(tab) : children;

  return (
    <div className="dlg" role="presentation" onMouseDown={onClose}>
      <div
        className={`dlg__panel${wide ? " dlg__panel--wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={heading}
        tabIndex={-1}
        ref={panel}
        onKeyDown={onKeyDown}
        // The backdrop closes on press; this stops a press inside the panel — or a
        // drag that began inside it — from counting as one.
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="dlg__head">
          <h2 id={heading}>{title}</h2>
          <button type="button" className="dlg__x" onClick={onClose} aria-label="Close">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>

        {tabs && tabs.length > 1 ? (
          <div className="dlg__tabs" role="tablist">
            {tabs.map((label, index) => (
              <button
                key={label}
                type="button"
                role="tab"
                aria-selected={tab === index}
                className={`dlg__tab${tab === index ? " is-on" : ""}`}
                onClick={() => setTab(index)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}

        <div className="dlg__body">{body}</div>

        <footer className="dlg__foot">
          {footer}
          <button type="button" className="btn btn--outline" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
