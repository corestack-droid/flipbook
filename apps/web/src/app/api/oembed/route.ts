import { NextResponse } from "next/server";
import { bookUrl, embedUrl, getBook, loadManifest } from "@/lib/books";

export const runtime = "nodejs";

/**
 * oEmbed discovery.
 *
 * Cheap to implement and it makes flipbooks paste-to-embed in Notion,
 * WordPress, Slack and Medium without anyone writing an integration — the best
 * distribution-per-line-of-code in the product (SPEC.md §1.2).
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const target = searchParams.get("url");
  if (!target) {
    return NextResponse.json({ error: "url is required" }, { status: 400 });
  }

  const slug = /\/(?:b|embed)\/([a-z0-9-]+)/.exec(target)?.[1];
  if (!slug) {
    return NextResponse.json({ error: "Unrecognised url" }, { status: 404 });
  }

  const book = await getBook(slug);
  if (!book || book.status !== "ready") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const manifest = await loadManifest(slug);
  const first = manifest?.pages[0];
  const aspect = first && first.width > 0 ? first.height / first.width : 1.414;

  const maxWidth = Number(searchParams.get("maxwidth")) || 800;
  const width = Math.min(maxWidth, 1200);
  // A spread is two pages wide, so the embed box has to account for both.
  const height = Math.round((width / 2) * aspect) + 96;

  return NextResponse.json({
    type: "rich",
    version: "1.0",
    title: book.title ?? "Quire",
    provider_name: "Quire",
    provider_url: bookUrl(slug).replace(`/b/${slug}`, ""),
    width,
    height,
    thumbnail_url: manifest?.pages[0]?.images.screen ?? null,
    html: `<iframe src="${embedUrl(slug)}" width="${width}" height="${height}" frameborder="0" allowfullscreen style="border:0;max-width:100%"></iframe>`,
  });
}
