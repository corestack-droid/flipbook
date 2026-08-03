import { notFound } from "next/navigation";
import { viewerScript, viewerStyles } from "@/lib/viewer-assets";
import Script from "next/script";
import { ViewerMount } from "@/components/ViewerMount";
import { getBook, manifestUrl } from "@/lib/books";
import { Unlock } from "@/components/Unlock";
import { isProtected, isUnlocked } from "@/lib/protect";
import { gateOf, shouldAskForEmail } from "@/lib/leads";
import { LeadForm } from "@/components/LeadForm";

export const dynamic = "force-dynamic";

/** Chrome-free viewer for iframing into someone else's page. */
export default async function EmbedPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book || book.status !== "ready") notFound();

  // The same gate as the full page. An embed is the document on somebody else's
  // site, so leaving it open would make the password bypassable by iframing it.
  if (isProtected(book) && !(await isUnlocked(book))) {
    return <Unlock slug={slug} title={book.title} />;
  }

  // The embed asks too. Leaving it open would make the gate bypassable by
  // iframing the book, which is the first thing anyone would try.
  if (await shouldAskForEmail(book)) {
    return <LeadForm slug={slug} title={book.title} gate={gateOf(book)} />;
  }

  return (
    <>
      <link rel="stylesheet" href={viewerStyles} />
      <Script id="flipbook-bundle" src={viewerScript} strategy="afterInteractive" />
      <div className="viewer">
        <ViewerMount
          manifestUrl={isProtected(book) ? `/api/books/${slug}/manifest` : await manifestUrl(slug)}
          slug={slug}
          chrome="minimal"
        />
      </div>
    </>
  );
}
