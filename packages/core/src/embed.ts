/**
 * Turning a URL somebody pasted into one that can actually be framed.
 *
 * This exists because of a specific failure: paste a YouTube link — the one in the
 * address bar, which is what anybody would paste — and the overlay renders an iframe
 * that says "www.youtube.com refused to connect". YouTube sends
 * `X-Frame-Options: SAMEORIGIN` on `/watch`, so a watch URL can never be framed by
 * anyone. Only `/embed/<id>` can. Vimeo is the same: `vimeo.com/<id>` is a page,
 * `player.vimeo.com/video/<id>` is the player.
 *
 * Expecting the person adding a video to know that is unreasonable — the URL they
 * have is the URL they were given. So the translation happens here.
 *
 * Deliberately narrow. Anything this does not recognise is returned untouched,
 * because "any embeddable URL" is a supported case and guessing at an unknown
 * provider's embed scheme would break URLs that already worked.
 *
 * No imports: this is bundled into the viewer, which ships to other people's pages.
 */

/** YouTube ids are eleven characters of base64url. Anything else is not an id. */
const YT_ID = /^[\w-]{11}$/;
const VIMEO_ID = /^\d+$/;
/** An unlisted Vimeo video carries a hash that the player needs as `h`. */
const VIMEO_HASH = /^[\da-z]+$/i;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

/**
 * Seconds into the video to begin.
 *
 * YouTube writes this three ways depending on where the link came from: `t=90`,
 * `t=1m30s`, and `start=90`. The share dialog's "start at" checkbox produces the
 * first, which is the one most likely to be pasted.
 */
function startSeconds(params: URLSearchParams): number | null {
  const raw = params.get("start") ?? params.get("t");
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parts = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!parts || !parts.slice(1).some(Boolean)) return null;
  const [h, m, s] = parts.slice(1).map((n) => Number(n ?? 0) || 0);
  return h * 3600 + m * 60 + s;
}

/**
 * The framable form of a video URL, or the URL unchanged if it is not a provider
 * this knows about.
 *
 * Already-correct embed URLs pass through untouched, so running this twice is safe —
 * which matters, because it runs both when an overlay is saved and again when one is
 * rendered.
 */
export function embedUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }

  const host = url.hostname.toLowerCase();

  if (YOUTUBE_HOSTS.has(host)) {
    // Already an embed. Left exactly as it is, including any parameters chosen
    // deliberately — this is the one case where the caller knew what they wanted.
    if (url.pathname.startsWith("/embed/")) return raw;

    const id =
      url.pathname === "/watch"
        ? url.searchParams.get("v")
        : // /shorts/<id> and /live/<id> are both watchable pages with an id in the path.
          /^\/(?:shorts|live|v)\/([\w-]+)/.exec(url.pathname)?.[1];

    if (!id || !YT_ID.test(id)) return raw;

    const embed = new URL(`https://www.youtube.com/embed/${id}`);
    const start = startSeconds(url.searchParams);
    if (start) embed.searchParams.set("start", String(start));
    // A `list` is a playlist the link was shared from; the player honours it.
    const list = url.searchParams.get("list");
    if (list && /^[\w-]{2,64}$/.test(list)) embed.searchParams.set("list", list);
    return embed.toString();
  }

  if (host === "youtu.be") {
    const id = url.pathname.slice(1).split("/")[0];
    if (!id || !YT_ID.test(id)) return raw;
    const embed = new URL(`https://www.youtube.com/embed/${id}`);
    const start = startSeconds(url.searchParams);
    if (start) embed.searchParams.set("start", String(start));
    return embed.toString();
  }

  if (host === "vimeo.com" || host === "www.vimeo.com") {
    const [id, hash] = url.pathname.slice(1).split("/");
    if (!id || !VIMEO_ID.test(id)) return raw;
    const embed = new URL(`https://player.vimeo.com/video/${id}`);
    // `/<id>/<hash>` is how an unlisted video is shared, and the player refuses it
    // without the hash passed as `h`.
    if (hash && VIMEO_HASH.test(hash)) embed.searchParams.set("h", hash);
    const start = startSeconds(url.searchParams);
    if (start) embed.hash = `#t=${start}s`;
    return embed.toString();
  }

  return raw;
}

/**
 * The same URL, told to start playing.
 *
 * The overlay mounts its iframe on a click, so the video ought to play from that one
 * press — mounting a paused player that needs a second click on the provider's own
 * button is the other half of "the video does not play".
 *
 * Only applied to providers whose parameters are known. Appending `autoplay=1` to an
 * arbitrary third-party URL is as likely to break it as to help.
 */
export function autoplayUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }

  const host = url.hostname.toLowerCase();

  if (YOUTUBE_HOSTS.has(host) && url.pathname.startsWith("/embed/")) {
    url.searchParams.set("autoplay", "1");
    // Without this, iOS Safari takes the video fullscreen instead of playing it in
    // place, which loses the page it was sitting on.
    url.searchParams.set("playsinline", "1");
    return url.toString();
  }

  if (host === "player.vimeo.com") {
    url.searchParams.set("autoplay", "1");
    return url.toString();
  }

  return raw;
}
