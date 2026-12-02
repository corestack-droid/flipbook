import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { decodeForUpload } from "./textures.js";

/**
 * `decodeForUpload` exists for one reason: to get a page's decode off the main thread before
 * the warm uploads it. So what it hands `createImageBitmap` is the whole contract.
 *
 * Handed the `<img>`, Chrome decodes synchronously, inside the call, on the main thread —
 * measured on the production build at 14–23ms per 1600×2071 page, the call returning with its
 * promise already settled. The warm asks for several pages per pass, so after every landing the
 * idle callback ran 41–59ms (one run, 275ms) with "Decode Image" making up most of it, and a reader
 * who turned again inside that window got a stutter. Handed a Blob of the same bytes, the call
 * returns in ~0ms and the decode happens on another thread. The element is the bug; the bytes
 * are the fix.
 */

const PAGE = "/assets/books/ab12cd34/pages/0003.screen.webp?v=k2";
const BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 7, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

interface BitmapCall {
  source: unknown;
  options: unknown;
}

let calls: BitmapCall[];
let fetched: string[];
let realFetch: typeof globalThis.fetch;
let realCib: unknown;

/** An `<img>` as the warm sees it: loaded, decoded for display, `currentSrc` chosen off a srcset. */
function pageImage(): HTMLImageElement {
  return {
    currentSrc: `http://localhost${PAGE}`,
    // The 1x candidate, deliberately different: the 2x one is what the display chose.
    src: "http://localhost/assets/books/ab12cd34/pages/0003.compact.webp?v=k2",
    complete: true,
    naturalWidth: 1600,
    naturalHeight: 2071,
  } as unknown as HTMLImageElement;
}

const BITMAP = { width: 1600, height: 2071, close() {} } as unknown as ImageBitmap;

beforeEach(() => {
  calls = [];
  fetched = [];
  realFetch = globalThis.fetch;
  realCib = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async (
    source: unknown,
    options: unknown,
  ) => {
    calls.push({ source, options });
    return BITMAP;
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetched.push(String(input));
    return new Response(BYTES, { status: 200, headers: { "Content-Type": "image/webp" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = realCib;
});

describe("decodeForUpload", () => {
  it("decodes the page's bytes, never the element, so the decode leaves the main thread", async () => {
    const bitmap = await decodeForUpload(pageImage());

    strictEqual(bitmap, BITMAP);
    strictEqual(calls.length, 1);
    const { source, options } = calls[0];
    ok(source instanceof Blob, `createImageBitmap was handed ${Object.prototype.toString.call(source)}, not a Blob`);
    deepStrictEqual(new Uint8Array(await source.arrayBuffer()), BYTES);
    // Unchanged from before, and still load-bearing: the shader premultiplies and the sampler
    // linearises, so a bitmap arriving premultiplied or colour-converted is done twice.
    deepStrictEqual(options, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  });

  it("reads the variant the display chose, not the element's fallback src", async () => {
    await decodeForUpload(pageImage());

    // `book.ts` keys the texture on `currentSrc || src`. Decoding `src` here would upload the 1x
    // raster under the 2x key, and `stale()` would never notice the page is soft.
    deepStrictEqual(fetched, [`http://localhost${PAGE}`]);
  });

  it("falls back to src when no candidate has been chosen yet", async () => {
    const image = pageImage();
    (image as unknown as { currentSrc: string }).currentSrc = "";

    await decodeForUpload(image);

    deepStrictEqual(fetched, ["http://localhost/assets/books/ab12cd34/pages/0003.compact.webp?v=k2"]);
  });

  it("decodes a page from its URL alone, with no element built for it", async () => {
    /*
     * The warm used to need the page's `<img>` mounted and loaded before it could even begin, and
     * page elements are built only in an idle callback between turns. A reader turning back to back
     * leaves no idle time, so every turn opened onto pages with nothing but their 20×26 blur
     * placeholder uploaded — measured on the production build at a press every 700ms: 46–60 of 60
     * frames of a turn drew a placeholder. The bytes are all the decode needs.
     */
    const bitmap = await decodeForUpload(`http://localhost${PAGE}`);

    strictEqual(bitmap, BITMAP);
    deepStrictEqual(fetched, [`http://localhost${PAGE}`]);
    ok(calls[0].source instanceof Blob);
  });

  /*
   * Null means "upload the element instead", which is the path every page took before this —
   * slower, not broken. Each of these must land there rather than throw, and none may decode
   * something that is not the page.
   */
  for (const [name, respond] of [
    ["the fetch is refused (a CSP without the asset origin, a dropped connection)", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the response is not the page (a 404, an expired unlock)", () => Promise.resolve(new Response("gone", { status: 404 }))],
  ] as const) {
    it(`yields null, without decoding anything, when ${name}`, async () => {
      globalThis.fetch = (async () => respond()) as unknown as typeof fetch;

      strictEqual(await decodeForUpload(pageImage()), null);
      strictEqual(calls.length, 0);
    });
  }

  it("yields null when the bytes will not decode", async () => {
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => {
      throw new DOMException("The source image could not be decoded.", "InvalidStateError");
    };

    strictEqual(await decodeForUpload(pageImage()), null);
  });
});
