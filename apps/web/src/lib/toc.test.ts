import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten, MAX_ENTRIES, MAX_TITLE, readToc, readTocEntry } from "./toc.js";

test("an ordinary entry survives", () => {
  assert.deepEqual(readTocEntry({ title: "Autumn", page: 4 }, 20), { title: "Autumn", page: 4 });
});

test("a numeric string is a page — a number input sends one", () => {
  assert.deepEqual(readTocEntry({ title: "Autumn", page: "4" }, 20), { title: "Autumn", page: 4 });
});

test("a missing page is refused rather than becoming the cover", () => {
  // `Number(null)` is 0 and 0 is a real page, so without a type check first this would
  // silently become a contents entry pointing at page one.
  for (const page of [null, undefined, "", "  ", true, {}, []]) {
    assert.equal(readTocEntry({ title: "Autumn", page }, 20), null);
  }
});

test("a page outside the book is refused", () => {
  assert.equal(readTocEntry({ title: "Autumn", page: 20 }, 20), null);
  assert.equal(readTocEntry({ title: "Autumn", page: -1 }, 20), null);
  assert.equal(readTocEntry({ title: "Autumn", page: 1.5 }, 20), null);
});

test("the last page is inside the book", () => {
  assert.deepEqual(readTocEntry({ title: "End", page: 19 }, 20), { title: "End", page: 19 });
});

test("an untitled entry is refused — it is an abandoned row, not a line", () => {
  assert.equal(readTocEntry({ title: "", page: 3 }, 20), null);
  assert.equal(readTocEntry({ title: "   ", page: 3 }, 20), null);
  assert.equal(readTocEntry({ page: 3 }, 20), null);
});

test("a title is trimmed and bounded", () => {
  assert.deepEqual(readTocEntry({ title: "  Autumn  ", page: 1 }, 20), {
    title: "Autumn",
    page: 1,
  });
  const long = readTocEntry({ title: "x".repeat(500), page: 1 }, 20);
  assert.equal(long?.title.length, MAX_TITLE);
});

test("children are dropped: an authored list is one level deep", () => {
  const entry = readTocEntry(
    { title: "Part one", page: 1, children: [{ title: "Chapter", page: 2 }] },
    20,
  );
  assert.deepEqual(entry, { title: "Part one", page: 1 });
});

test("one bad entry fails the whole request", () => {
  // Rather than saving a shorter list than was sent, which loses somebody's work with
  // no way to tell it happened.
  assert.equal(readToc([{ title: "Good", page: 1 }, { title: "", page: 2 }], 20), null);
});

test("an empty list is a legitimate list", () => {
  // Not the same as never having written one: this is somebody deleting every entry.
  assert.deepEqual(readToc([], 20), []);
});

test("anything that is not a list is refused", () => {
  for (const raw of [null, undefined, {}, "entries", 5]) {
    assert.equal(readToc(raw, 20), null);
  }
});

test("an absurd number of entries is refused", () => {
  const many = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ title: "x", page: 0 }));
  assert.equal(readToc(many, 20), null);
  const just = Array.from({ length: MAX_ENTRIES }, () => ({ title: "x", page: 0 }));
  assert.equal(readToc(just, 20)?.length, MAX_ENTRIES);
});

test("flatten keeps reading order and loses only the nesting", () => {
  const nested = [
    { title: "One", page: 0, children: [{ title: "One.a", page: 1 }] },
    { title: "Two", page: 2 },
  ];
  assert.deepEqual(flatten(nested), [
    { title: "One", page: 0 },
    { title: "One.a", page: 1 },
    { title: "Two", page: 2 },
  ]);
});

test("flatten bounds a pathological outline", () => {
  const huge = Array.from({ length: MAX_ENTRIES + 50 }, (_, i) => ({ title: `n${i}`, page: 0 }));
  assert.equal(flatten(huge).length, MAX_ENTRIES);
});
