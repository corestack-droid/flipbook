import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import Script from "next/script";
import { viewerScript, viewerStyles } from "@/lib/viewer-assets";
import { ViewerMount } from "@/components/ViewerMount";
import { AppNav } from "@/components/AppNav";
import { Editor } from "@/components/Editor";
import { bookUrl, embedUrl, getBook, loadManifest, manifestUrl } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { RenderStatus } from "@/components/RenderStatus";
import { isProtected, isUnlocked } from "@/lib/protect";

export const dynamic = "force-dynamic";

/**
 * The editor.
 *
 * Split out from `/b/[slug]`, which is the link people paste. That route used to
 * render this shell to whoever opened it — and for an unclaimed book that is
 * everybody, because the slug is the credential and `canEdit` is true for any
 * visitor. So a reader who was sent a catalogue got a sidebar of controls; on a
 * claimed book they got a sidebar where every control answers 403.
 *
 * Never indexed. This is a working surface, and the shareable one already unfurls
 * properly on its own.
 */
export const metadata: Metadata = {
  title: "Edit · Quire",
  robots: { index: false, follow: false },
};

export default async function EditPage({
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

  // Not yours: no editor. Sending someone to the book they asked for beats an
  // error page, and it is where the link would have taken them anyway.
  if (!(await canEdit(book))) redirect(`/b/${slug}`);

  // Not rendered yet, or failed. This used to redirect away — which meant the
  // only books with no owner-facing screen were the ones that needed one, because
  // retrying a failed render and replacing its file both live here.
  if (book.status !== "ready") {
    return <RenderStatus slug={slug} initialTitle={book.title ?? ""} />;
  }

  // A password is about reading. Editing needs the same unlock, because the
  // sidebar shows the book beside it.
  if (isProtected(book) && !(await isUnlocked(book))) redirect(`/b/${slug}`);

  const manifest = await loadManifest(slug);
  const manifestHref = isProtected(book)
    ? `/api/books/${slug}/manifest`
    : await manifestUrl(slug);

  return (
    <>
      <link rel="stylesheet" href={viewerStyles} />
      <link rel="preload" as="script" href={viewerScript} />
      <Script id="flipbook-bundle" src={viewerScript} strategy="afterInteractive" />
      {/* The shell carries the title, so the viewer runs in `minimal` chrome —
          two title bars is one too many. */}
      <div className="app">
        <AppNav slug={slug} />
        <div className="app-body">
          <Editor
            slug={slug}
            pageUrl={bookUrl(slug)}
            embedUrl={embedUrl(slug)}
            initialTitle={book.title ?? ""}
            initialSubtitle={book.subtitle ?? ""}
            openPanel={typeof query.panel === "string" ? query.panel : undefined}
            initialProtected={isProtected(book)}
            initialLogoUrl={manifest?.theme?.logoUrl ?? null}
            initialAudioUrl={manifest?.theme?.audioUrl ?? null}
            pageCount={book.pageCount ?? manifest?.pageCount ?? 0}
          />
          <ViewerMount manifestUrl={manifestHref} slug={slug} chrome="minimal" />
        </div>
      </div>
    </>
  );
}
