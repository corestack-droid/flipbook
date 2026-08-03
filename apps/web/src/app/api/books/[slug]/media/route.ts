import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import sharp from "sharp";
import { createStorage } from "@flipbook/core/config";
import { IMMUTABLE } from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Media for an overlay: an image, a short video, or audio.
 *
 * Kept separate from the logo endpoint even though they rub shoulders. The logo is
 * one file with one meaning, re-encoded to a known size; this is a small library
 * belonging to a book, and video cannot be re-encoded here at all — there is no
 * ffmpeg in a request, and there should not be.
 *
 * **Video is capped hard, and that is a cost decision rather than a technical
 * one.** Rendered pages run about 7 MB a document, so R2's free 10 GB holds
 * roughly 1,500 books; a single unbounded video would eat what a hundred
 * documents do. 25 MB is enough for the short muted loop this is actually for —
 * a fabric drape, a product turning — and anything longer belongs on YouTube,
 * which the `embed` overlay exists for.
 */

const LIMITS = {
  image: 8 * 1024 * 1024,
  video: 25 * 1024 * 1024,
  audio: 12 * 1024 * 1024,
} as const;

const ACCEPTED: Record<keyof typeof LIMITS, Set<string>> = {
  image: new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  // H.264 in MP4 is the only combination that plays everywhere without a
  // transcode. WebM is accepted because Chrome and Firefox take it and somebody
  // will have one; Safari may not, which is why MP4 is what the UI asks for.
  video: new Set(["video/mp4", "video/webm"]),
  audio: new Set(["audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav"]),
};

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
};

export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  let file: File | null = null;
  let kind: keyof typeof LIMITS = "image";
  try {
    const form = await request.formData();
    const value = form.get("file");
    if (value instanceof File) file = value;
    const asked = form.get("kind");
    if (asked === "video" || asked === "audio" || asked === "image") kind = asked;
  } catch {
    return NextResponse.json({ error: "Expected a file upload." }, { status: 400 });
  }
  if (!file) return NextResponse.json({ error: "No file uploaded." }, { status: 400 });

  if (!ACCEPTED[kind].has(file.type)) {
    const wanted =
      kind === "video" ? "an MP4" : kind === "audio" ? "an MP3, M4A, OGG or WAV" : "a PNG, JPEG, WebP or GIF";
    return NextResponse.json({ error: `Send ${wanted}.` }, { status: 415 });
  }
  if (file.size > LIMITS[kind]) {
    const mb = LIMITS[kind] / 1024 / 1024;
    return NextResponse.json(
      {
        error:
          kind === "video"
            ? `That video is over ${mb} MB. Overlay video is for a short silent loop — for anything longer, add it as a YouTube or Vimeo embed instead.`
            : `That file is over ${mb} MB.`,
      },
      { status: 413 },
    );
  }

  let body: Uint8Array = new Uint8Array(await file.arrayBuffer());
  let contentType = file.type;
  let extension = EXTENSIONS[file.type] ?? "bin";

  if (kind === "image") {
    // Re-encoded, like the logo: it bounds the size, normalises the format, and
    // means the bytes served from our origin are bytes we produced. `sharp`
    // failing here is also the real content check — the declared type is only
    // the client's opinion.
    try {
      const out = await sharp(Buffer.from(body))
        .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 86 })
        .toBuffer();
      body = new Uint8Array(out);
      contentType = "image/webp";
      extension = "webp";
    } catch {
      return NextResponse.json(
        { error: "That file could not be read as an image." },
        { status: 400 },
      );
    }
  }

  // Content-addressed, so re-uploading the same file is free and replacing one
  // never serves a stale copy from an immutable cache.
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
  const key = `books/${slug}/media/${hash}.${extension}`;

  const storage = await createStorage();
  await storage.put({ key, body, contentType, cacheControl: IMMUTABLE });

  return NextResponse.json({ url: storage.url(key), kind, contentType, bytes: body.byteLength });
}
