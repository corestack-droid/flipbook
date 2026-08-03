import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectLogo, logoNote, logoProblem } from "./logo.js";

/**
 * Pixels are built by hand here rather than encoded and decoded, because the question
 * is what the numbers mean, not whether sharp works.
 */
const fill = (pixels: number, [r, g, b, a]: number[]) => {
  const buf = Buffer.alloc(pixels * 4);
  for (let i = 0; i < pixels * 4; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
};

/** `ink` opaque pixels of one colour, the rest transparent. */
const partial = (pixels: number, ink: number, colour: number[]) => {
  const buf = fill(pixels, [0, 0, 0, 0]);
  for (let i = 0; i < ink * 4; i += 4) {
    buf[i] = colour[0];
    buf[i + 1] = colour[1];
    buf[i + 2] = colour[2];
    buf[i + 3] = 255;
  }
  return buf;
};

test("a flat white rectangle is refused — this is the one that got through", () => {
  const look = inspectLogo(fill(1000, [255, 255, 255, 255]), 1000);
  assert.equal(look.opaque, true);
  assert.equal(look.range, 0);
  assert.match(logoProblem(look) ?? "", /single flat colour/);
});

test("a flat rectangle of any other colour is refused too", () => {
  for (const colour of [
    [0, 0, 0, 255],
    [12, 28, 61, 255],
    [200, 30, 30, 255],
  ]) {
    assert.notEqual(logoProblem(inspectLogo(fill(500, colour), 500)), null);
  }
});

test("a completely transparent image is refused, with a different reason", () => {
  const look = inspectLogo(fill(500, [255, 255, 255, 0]), 500);
  assert.equal(look.ink, 0);
  assert.match(logoProblem(look) ?? "", /completely transparent/);
});

test("a white wordmark on transparency is accepted — the shape carries it", () => {
  // One flat colour, but mostly see-through: exactly what a logo for a dark
  // background looks like, and refusing it would be wrong.
  const look = inspectLogo(partial(1000, 300, [255, 255, 255]), 1000);
  assert.equal(look.range, 0);
  assert.equal(look.opaque, false);
  assert.equal(logoProblem(look), null);
});

test("a real logo with contrast is accepted and says nothing", () => {
  const buf = fill(1000, [255, 255, 255, 255]);
  // Dark artwork over part of a white plate.
  for (let i = 0; i < 200 * 4; i += 4) {
    buf[i] = 16;
    buf[i + 1] = 24;
    buf[i + 2] = 40;
  }
  const look = inspectLogo(buf, 1000);
  assert.equal(logoProblem(look), null);
  // Opaque, so it does get the note about sitting on the dark bar.
  assert.match(logoNote(look) ?? "", /solid background/);
});

test("a transparent logo gets no note at all", () => {
  const buf = partial(1000, 300, [10, 20, 30]);
  // Give it some contrast so it is a plausible logo.
  buf[0] = 240;
  buf[1] = 240;
  buf[2] = 240;
  const look = inspectLogo(buf, 1000);
  assert.equal(logoProblem(look), null);
  assert.equal(logoNote(look), null);
});

test("a hairline of anti-aliasing does not count as transparency", () => {
  // 1% see-through is the soft edge of an opaque rectangle, not an intent.
  const buf = fill(1000, [255, 255, 255, 255]);
  for (let i = 0; i < 10 * 4; i += 4) buf[i + 3] = 0;
  const look = inspectLogo(buf, 1000);
  assert.equal(look.opaque, true);
  assert.notEqual(logoProblem(look), null);
});

test("faint alpha is background, not ink", () => {
  // Alpha 12 is invisible in practice; counting it as artwork would let a nearly
  // blank image pass by technicality.
  const buf = fill(1000, [255, 255, 255, 12]);
  assert.equal(inspectLogo(buf, 1000).ink, 0);
});

test("an empty image does not divide by zero", () => {
  const look = inspectLogo(Buffer.alloc(0), 0);
  assert.equal(look.ink, 0);
  assert.equal(look.transparent, 0);
  assert.notEqual(logoProblem(look), null);
});
