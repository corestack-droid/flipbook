import assert from "node:assert/strict";
import test from "node:test";
import { MIN_SIDE, readLinkUrl, readMediaUrl, readOverlay, readRect, readUrl } from "./overlays.js";

/**
 * What an overlay endpoint will and will not accept.
 *
 * These rules were each verified once, by hand, with curl against a running server.
 * That is the wrong place for them to live: this is the boundary between a public
 * endpoint and content rendered inside other people's pages, and it should not be
 * possible to weaken it without a test going red.
 */

const PAGES = 20;
const RECT = [0.1, 0.1, 0.3, 0.2];

test("a link to a URL survives, with its scheme intact", () => {
  const overlay = readOverlay(
    { kind: "link", rect: RECT, target: { type: "url", url: "https://example.com/a?b=1#c" } },
    PAGES,
  );
  assert.equal(overlay?.kind, "link");
  assert.deepEqual(overlay && "target" in overlay ? overlay.target : null, {
    type: "url",
    url: "https://example.com/a?b=1#c",
  });
});

test("script URLs are refused, however they are dressed up", () => {
  // The whole reason this function exists. Each of these is a way to run script on
  // whatever page the viewer is embedded in.
  for (const url of [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "  javascript:alert(1)  ",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/uuid",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
  ]) {
    assert.equal(
      readOverlay({ kind: "link", rect: RECT, target: { type: "url", url } }, PAGES),
      null,
      url,
    );
  }
});

test("mailto and tel are fine on a link, and refused on media", () => {
  // A link is something to follow; media is something to fetch and render. The
  // allow-lists differ on purpose rather than by oversight.
  assert.ok(readOverlay({ kind: "link", rect: RECT, target: { type: "url", url: "mailto:a@b.com" } }, PAGES));
  assert.ok(readOverlay({ kind: "link", rect: RECT, target: { type: "url", url: "tel:+441234" } }, PAGES));
  assert.equal(readOverlay({ kind: "image", rect: RECT, url: "mailto:a@b.com" }, PAGES), null);
});

test("an embed must be https — an iframe on somebody else's page", () => {
  assert.ok(readOverlay({ kind: "embed", rect: RECT, url: "https://www.youtube.com/embed/x" }, PAGES));
  assert.equal(readOverlay({ kind: "embed", rect: RECT, url: "http://www.youtube.com/embed/x" }, PAGES), null);
});

test("our own paths are allowed; protocol-relative ones are not", () => {
  // `/books/…` is a file we stored, resolved against the viewer's origin.
  assert.equal(readUrl("/assets/books/abc/media/deadbeef.mp4", ["https:"]), "/assets/books/abc/media/deadbeef.mp4");
  // `//host/x` looks relative and is not: it leaves the origin entirely.
  assert.equal(readUrl("//evil.example/x.mp4", ["https:"]), null);
});

test("a page link must point at a page that exists", () => {
  assert.ok(readOverlay({ kind: "link", rect: RECT, target: { type: "page", page: 0 } }, PAGES));
  assert.ok(readOverlay({ kind: "link", rect: RECT, target: { type: "page", page: PAGES - 1 } }, PAGES));
  // `null`, `""` and `true` are here because `Number()` turns them into 0 or 1,
  // which are valid page numbers — the coercion has to be gated on the type first.
  for (const page of [-1, PAGES, PAGES + 500, 1.5, Number.NaN, "three", null, undefined, {}, [], true, "", " "]) {
    assert.equal(
      readOverlay({ kind: "link", rect: RECT, target: { type: "page", page } }, PAGES),
      null,
      String(page),
    );
  }
});

test("a numeric string page is coerced, deliberately", () => {
  // A number input sends its value as a string. Coercing first and validating after
  // is safe — the range and integer checks still run — and refusing "3" would make
  // the endpoint fussy about something that cannot do any harm.
  const overlay = readOverlay(
    { kind: "link", rect: RECT, target: { type: "page", page: "3" } },
    PAGES,
  );
  assert.deepEqual(overlay && "target" in overlay ? overlay.target : null, {
    type: "page",
    page: 3,
  });
});

test("video defaults to muted and looping", () => {
  // An unmuted video that starts on its own is the most disliked thing a document
  // can do, so silence is what you get unless you ask otherwise.
  const overlay = readOverlay({ kind: "video", rect: RECT, url: "https://x/y.mp4" }, PAGES);
  assert.equal(overlay && "muted" in overlay ? overlay.muted : null, true);
  assert.equal(overlay && "loop" in overlay ? overlay.loop : null, true);

  const unmuted = readOverlay(
    { kind: "video", rect: RECT, url: "https://x/y.mp4", muted: false, loop: false },
    PAGES,
  );
  assert.equal(unmuted && "muted" in unmuted ? unmuted.muted : null, false);
});

test("an unknown kind is refused rather than ignored", () => {
  // Silently dropping it would give somebody a book with a hole where they put
  // something, and no explanation.
  assert.equal(readOverlay({ kind: "iframe", rect: RECT, url: "https://x" }, PAGES), null);
  assert.equal(readOverlay({ kind: "script", rect: RECT, url: "https://x" }, PAGES), null);
  assert.equal(readOverlay({ rect: RECT, url: "https://x" }, PAGES), null);
});

test("an id is generated when none is given, and kept when one is", () => {
  const made = readOverlay({ kind: "link", rect: RECT, target: { type: "page", page: 1 } }, PAGES);
  assert.match(made!.id, /^[0-9a-f-]{36}$/);

  const kept = readOverlay(
    { id: "mine-123", kind: "link", rect: RECT, target: { type: "page", page: 1 } },
    PAGES,
  );
  assert.equal(kept!.id, "mine-123");
});

test("labels are trimmed and bounded; blank means absent", () => {
  const long = readOverlay(
    { kind: "link", rect: RECT, target: { type: "page", page: 1 }, label: "x".repeat(500) },
    PAGES,
  );
  assert.equal(long!.label!.length, 200);

  const blank = readOverlay(
    { kind: "link", rect: RECT, target: { type: "page", page: 1 }, label: "   " },
    PAGES,
  );
  assert.equal(blank!.label, undefined);
});

test("a rect must be inside the page", () => {
  assert.deepEqual(readRect([0, 0, 1, 1]), [0, 0, 1, 1]);
  for (const rect of [
    [0.9, 0.9, 0.5, 0.5], // runs off the right and bottom
    [-0.1, 0, 0.5, 0.5], // starts outside
    [0, -0.1, 0.5, 0.5],
    [0.5, 0.5, 0.6, 0.1], // wider than what is left
  ]) {
    assert.equal(readRect(rect), null, JSON.stringify(rect));
  }
});

test("a rect too small to hit is refused", () => {
  assert.equal(readRect([0.1, 0.1, MIN_SIDE / 2, 0.2]), null);
  assert.equal(readRect([0.1, 0.1, 0.2, MIN_SIDE / 2]), null);
  assert.ok(readRect([0.1, 0.1, MIN_SIDE, MIN_SIDE]));
});

test("a rect that is not four finite numbers is refused", () => {
  for (const rect of [
    undefined,
    null,
    "0,0,1,1",
    [0, 0, 1],
    [0, 0, 1, 1, 1],
    [0, 0, 1, Number.NaN],
    [0, 0, 1, Number.POSITIVE_INFINITY],
    { x: 0, y: 0, w: 1, h: 1 },
  ]) {
    assert.equal(readRect(rect), null, JSON.stringify(rect) ?? "undefined");
  }
});

test("a rect is rounded, not stored at full float precision", () => {
  // Four decimals is a tenth of a pixel on a 1000px page — enough for anything, and
  // it keeps a manifest from filling with 17-digit noise.
  assert.deepEqual(readRect([0.123456789, 0.5, 0.25, 0.25]), [0.1235, 0.5, 0.25, 0.25]);
});

test("a drag to the far edge is forgiven by a hair", () => {
  // Browsers measure a drag to the very edge as a shade over 1. Refusing that would
  // make the bottom-right corner of every page unusable.
  assert.ok(readRect([0, 0, 1.00005, 1.00005]));
  assert.equal(readRect([0, 0, 1.01, 1]), null);
});

test("readMediaUrl takes our paths and https, nothing else", () => {
  assert.equal(readMediaUrl("/assets/books/a/media/b.mp3"), "/assets/books/a/media/b.mp3");
  assert.equal(readMediaUrl("https://cdn.example/a.mp3"), "https://cdn.example/a.mp3");
  assert.equal(readMediaUrl("http://cdn.example/a.mp3"), null);
  assert.equal(readMediaUrl("javascript:alert(1)"), null);
  assert.equal(readMediaUrl("not a url"), null);
  assert.equal(readMediaUrl(""), null);
});

test("an absurdly long URL is refused", () => {
  assert.equal(readUrl(`https://x/${"a".repeat(3000)}`, ["https:"]), null);
});

test("a logo's link takes the link allow-list, not the media one", () => {
  /*
   * The logo is the one link on the page a reader never chose to follow, so it gets the
   * same allow-list an authored link does and no wider. `readMediaUrl` would have been the
   * lazy reuse — it is already imported by the theme route for the soundtrack — and it is
   * wrong in both directions: it refuses a phone number a publisher may legitimately want,
   * and it accepts a same-origin media path, which is not a destination.
   */
  assert.equal(readLinkUrl("https://example.com"), "https://example.com/");
  assert.equal(readLinkUrl("http://example.com/a"), "http://example.com/a");
  assert.ok(readLinkUrl("mailto:hello@example.com"));
  assert.ok(readLinkUrl("tel:+441234"));

  // The whole point of an allow-list rather than a blocklist.
  for (const hostile of [
    "javascript:alert(1)",
    "  javascript:alert(1)  ",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/x",
    "//example.com/protocol-relative",
    "not a url",
    "",
  ]) {
    assert.equal(readLinkUrl(hostile), null, `${hostile} should be refused`);
  }

  // And the asymmetry with media, stated so it cannot drift.
  assert.equal(readMediaUrl("mailto:hello@example.com"), null);
});
