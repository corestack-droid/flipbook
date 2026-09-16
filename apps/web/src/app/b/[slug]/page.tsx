import type { Metadata } from "next";
import { viewerScript, viewerStyles } from "@/lib/viewer-assets";
import { notFound } from "next/navigation";
import Script from "next/script";
import { bookUrl, getBook, loadManifest, manifestUrl } from "@/lib/books";
import { Unlock } from "@/components/Unlock";
import { isProtected, isUnlocked } from "@/lib/protect";
import { askAfterPages, gateOf, shouldAskForEmail } from "@/lib/leads";
import { LeadForm } from "@/components/LeadForm";
import { ReaderGate } from "@/components/ReaderGate";
import { siteUrl } from "@flipbook/core/config";

export const dynamic = "force-dynamic";

/**
 * The link is the product (SPEC.md §1.2), so it has to unfurl properly
 * everywhere it gets pasted.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return { title: "Not found" };

  const title = book.title ?? "Quire";
  // A protected book gets a deliberately empty card. An unfurl that shows the
  // cover, the page count and a preview image defeats the password before anyone
  // reaches it — the link is pasted into chats and mail threads, which is exactly
  // where the unfurl happens.
  if (isProtected(book)) {
    return {
      title,
      description: "This flipbook is password protected.",
      robots: { index: false, follow: false },
    };
  }

  const description = book.pageCount
    ? `A ${book.pageCount}-page document you can read like a book.`
    : "A document you can read like a book.";

  // The composed card, not page one. A raw page render unfurls as a sliver of
  // whatever the cover happens to be, with no title, no page count and nothing
  // saying it is a book. The route serves a card for every state, including
  // "still rendering", so this is always safe to point at.
  const image = `${siteUrl()}/og/${slug}.png`;

  return {
    title,
    description,
    alternates: {
      types: {
        "application/json+oembed": `/api/oembed?url=${encodeURIComponent(bookUrl(slug))}`,
      },
    },
    openGraph: {
      title,
      description,
      url: bookUrl(slug),
      type: "article",
      images: [{ url: image, width: 1200, height: 630 }],
    },
    twitter: {
      // Without `summary_large_image` X renders a 120px square crop and the
      // whole card collapses to a sliver of cover.
      card: "summary_large_image",
      title,
      description,
      images: [image],
    },
  };
}

export default async function BookPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const query = await searchParams;
  const book = await getBook(slug);
  if (!book) notFound();

  if (book.status !== "ready") {
    return (
      <main className="status">
        <p className="eyebrow">{book.status === "failed" ? "Failed" : "Rendering"}</p>
        <h1>{book.title ?? "Your flipbook"}</h1>
        <p className="lede">
          {book.status === "failed"
            ? (book.error ?? "This document could not be rendered.")
            : "Still rendering — this page will work as soon as it finishes."}
        </p>
      </main>
    );
  }

  // The gate. Reading is otherwise open to anyone with the link, which is the
  // promise the claim screen makes; a password is the owner opting out of that.
  const locked = isProtected(book) && !(await isUnlocked(book));
  if (locked) return <Unlock slug={slug} title={book.title} />;

  // After the password, deliberately. A locked book asks for the password first;
  // being asked for an address and *then* told you cannot read it anyway would be
  // a way of collecting addresses from people turned away at the next step.
  if (await shouldAskForEmail(book)) {
    return <LeadForm slug={slug} title={book.title} gate={gateOf(book)} />;
  }


  const manifest = await loadManifest(slug);
  // A protected book is served its manifest through the app, with every asset URL
  // rewritten to a gated proxy. An open book keeps pointing straight at storage,
  // which is the fast path and the reason R2's zero egress is worth having.
  const manifestHref = isProtected(book)
    ? `/api/books/${slug}/manifest`
    : await manifestUrl(slug);
  // The first spread, plus the two pages behind it that a first turn reveals.
  // Preloading is for the open path only. These URLs point at storage, so
  // emitting them for a protected book would publish exactly what the password is
  // meant to withhold — and the gated proxy needs the cookie, which a preload
  // without credentials does not send.
  /*
   * Declared the way the `<img>` will actually resolve, which is not the same as naming one file.
   *
   * The slot carries `srcset="compact 1x, screen 2x"` (see `pages.ts`), so a preload of `screen`
   * alone is a preload of the file a 1x display will not choose. Measured on the landscape fixture:
   * four `screen` files downloaded and never used — about 720KB — while the `compact` files the page
   * actually painted were not preloaded at all, so the six-hop discovery latency described below was
   * still paid in full on exactly the displays this was meant to help. `book.ts`'s runtime prefetch
   * already picks by density and explains why; the server preload never got the same treatment.
   *
   * `imageSrcSet` mirrors the slot rather than restating it, so the browser runs the same selection
   * twice and gets the same answer. `href` stays as the 1x candidate for anything that ignores the
   * srcset, matching `image.src`'s role as the fallback rather than the preferred pick.
   */
  const firstPages = isProtected(book)
    ? []
    : (manifest?.pages ?? [])
        .slice(0, 4)
        .filter((page) => Boolean(page.images.screen))
        .map((page) => ({
          href: page.images.compact ?? page.images.screen,
          srcSet: page.images.compact
            ? `${page.images.compact} 1x, ${page.images.screen} 2x`
            : undefined,
        }));

  return (
    <>
      <link rel="stylesheet" href={viewerStyles} />
      {/* Without these the first page image does not begin downloading until
          ~576ms: the browser cannot discover it before the HTML has loaded the
          Next bundles, hydrated, run the mount effect, fetched the viewer
          bundle and then fetched the manifest — six sequential hops, none of
          which the preload scanner can see through. The manifest is already in
          hand on the server, so the URLs can be declared up front and every
          fetch starts in parallel with the first byte of JavaScript. */}
      <link rel="preload" as="script" href={viewerScript} />
      {isProtected(book) ? null : (
        <link rel="preload" as="fetch" href={manifestHref} crossOrigin="anonymous" />
      )}
      {/* The cover is the only one a reader is looking at, so it is the only one that competes for
          priority. The other three are speculative — at equal priority they were bidding against
          the page on screen. */}
      {firstPages.map((page, index) => (
        <link
          key={page.href}
          rel="preload"
          as="image"
          href={page.href}
          imageSrcSet={page.srcSet}
          fetchPriority={index === 0 ? "high" : undefined}
        />
      ))}
      <Script id="flipbook-bundle" src={viewerScript} strategy="afterInteractive" />
      {/*
        Two different pages behind one URL, decided by who is asking.
        A reader gets the book: full viewer chrome, which is what carries the
        title, the subtitle and — the reason this split exists — the owner's own
        logo. `minimal` chrome hides `.fb-brand`, so on this route a book's logo
        rendered into the DOM at 0×0 and appeared nowhere at all.
        An owner gets the shell: nav, sidebar, and the viewer in `minimal` chrome
        because the shell already carries the title. Handing that sidebar to a
        reader was worse than redundant — on a claimed book every control in it
        answers 403, so it advertised editing that could not happen.
      */}
      {/*
        The share link shows the book, not the toolset.
        This used to render the editor shell to whoever opened it, which for an
        unclaimed book is everybody — the slug is the credential, so `canEdit` is
        true for any visitor and a reader was handed a sidebar. Editing now lives
        at `/b/<slug>/edit`, and this route is the one that gets pasted into mail.
        Full chrome, because that is what carries the title, the subtitle and the
        book owner's own logo; `minimal` hides `.fb-brand`, which is why an
        uploaded logo rendered at 0×0 and appeared nowhere.
      */}
      <ReaderGate
        slug={slug}
        title={book.title}
        gate={gateOf(book)}
        afterPages={await askAfterPages(book)}
        manifestUrl={manifestHref}
      />
    </>
  );
}
