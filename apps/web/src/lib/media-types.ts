/**
 * The content type a stored asset is served with, in one place.
 *
 * Two routes serve bytes out of storage — `/assets/*` for everything an open book
 * addresses, and `/api/books/<slug>/asset/*` for a protected one — and they had
 * separate copies of this map. The short copy was missing every audio and video
 * extension, so an overlay's video was served as `application/octet-stream` and
 * played nowhere. That was invisible while a public bucket answered those URLs
 * and R2 supplied the type; it becomes the normal path with `R2_PRIVATE`, and it
 * was already the normal path in local development.
 *
 * Keys are the extensions `gate.ts` allows, which is what keeps the two lists
 * honest: a format that route will serve has a type here.
 */
export const CONTENT_TYPES: Record<string, string> = {
  webp: "image/webp",
  json: "application/json",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
};

/** `application/octet-stream` is the honest answer for something unrecognised. */
export const contentTypeFor = (key: string): string =>
  CONTENT_TYPES[key.split(".").pop() ?? ""] ?? "application/octet-stream";
