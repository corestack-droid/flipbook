import { test } from "node:test";
import assert from "node:assert/strict";
import { autoplayUrl, embedUrl } from "./embed.js";

/**
 * The cases here are the URL forms a person actually has to hand: what the address
 * bar shows, what the Share button copies, what the mobile app produces. Every one of
 * them used to render an iframe that said "refused to connect".
 */

test("the address-bar URL becomes an embed", () => {
  assert.equal(
    embedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
  );
});

test("the short share URL becomes an embed", () => {
  assert.equal(
    embedUrl("https://youtu.be/dQw4w9WgXcQ"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
  );
});

test("shorts, live and /v/ all carry the id in the path", () => {
  for (const path of ["shorts", "live", "v"]) {
    assert.equal(
      embedUrl(`https://www.youtube.com/${path}/dQw4w9WgXcQ`),
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
    );
  }
});

test("mobile and music hosts are the same video", () => {
  for (const host of ["m.youtube.com", "music.youtube.com", "youtube.com"]) {
    assert.equal(
      embedUrl(`https://${host}/watch?v=dQw4w9WgXcQ`),
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
    );
  }
});

test("a start time survives, in all three of YouTube's spellings", () => {
  assert.equal(
    embedUrl("https://youtu.be/dQw4w9WgXcQ?t=90"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ?start=90",
  );
  assert.equal(
    embedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ?start=90",
  );
  assert.equal(
    embedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=90"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ?start=90",
  );
});

test("an hours-minutes-seconds start time adds up", () => {
  assert.equal(
    embedUrl("https://youtu.be/dQw4w9WgXcQ?t=1h2m3s"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ?start=3723",
  );
});

test("a start time of zero is not written out", () => {
  assert.equal(
    embedUrl("https://youtu.be/dQw4w9WgXcQ?t=0"),
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
  );
});

test("an already-correct embed URL is left exactly alone", () => {
  const already = "https://www.youtube.com/embed/dQw4w9WgXcQ?rel=0&modestbranding=1";
  assert.equal(embedUrl(already), already);
  // Including the privacy host, which is a deliberate choice worth preserving.
  const nocookie = "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ";
  assert.equal(embedUrl(nocookie), nocookie);
});

test("running it twice changes nothing the second time", () => {
  const once = embedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30");
  assert.equal(embedUrl(once), once);
});

test("a Vimeo page becomes the player", () => {
  assert.equal(embedUrl("https://vimeo.com/76979871"), "https://player.vimeo.com/video/76979871");
});

test("an unlisted Vimeo keeps the hash the player needs", () => {
  assert.equal(
    embedUrl("https://vimeo.com/76979871/abc123def"),
    "https://player.vimeo.com/video/76979871?h=abc123def",
  );
});

test("anything else is returned untouched — 'any embeddable URL' is supported", () => {
  for (const url of [
    "https://player.twitch.tv/?video=123",
    "https://open.spotify.com/embed/track/abc",
    "https://example.com/my-own-player",
  ]) {
    assert.equal(embedUrl(url), url);
  }
});

test("a malformed id is not rewritten into a broken embed", () => {
  // Twelve characters is not a YouTube id; better to leave the URL alone than to
  // build an embed URL that is confidently wrong.
  const odd = "https://www.youtube.com/watch?v=notanidatall12";
  assert.equal(embedUrl(odd), odd);
  const noId = "https://www.youtube.com/watch?list=PLabc";
  assert.equal(embedUrl(noId), noId);
});

test("something that is not a URL comes back as it went in", () => {
  assert.equal(embedUrl("not a url"), "not a url");
  assert.equal(embedUrl(""), "");
});

test("autoplay is added for players whose parameters are known", () => {
  const yt = autoplayUrl("https://www.youtube.com/embed/dQw4w9WgXcQ");
  assert.match(yt, /autoplay=1/);
  assert.match(yt, /playsinline=1/);
  assert.match(autoplayUrl("https://player.vimeo.com/video/76979871"), /autoplay=1/);
});

test("autoplay is not bolted onto a stranger's URL", () => {
  const other = "https://example.com/my-own-player";
  assert.equal(autoplayUrl(other), other);
  // Nor onto a YouTube watch page, which is not framable in the first place.
  const watch = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  assert.equal(autoplayUrl(watch), watch);
});

test("autoplay keeps the start time it was given", () => {
  const url = autoplayUrl(embedUrl("https://youtu.be/dQw4w9WgXcQ?t=42"));
  assert.match(url, /start=42/);
  assert.match(url, /autoplay=1/);
});
