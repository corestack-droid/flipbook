import { ImageResponse } from "next/og";
import { getBook, loadManifest } from "@/lib/books";
import { OG_CACHE, bareSlug, coverDataUrl, isLandscape, ogFonts } from "@/lib/og";
import { isProtected } from "@/lib/protect";
import { siteUrl } from "@flipbook/core/config";
import { Logo } from "@/components/Logo";

/**
 * `/og/[slug]` — the card a pasted link unfurls into.
 *
 * SPEC.md §1.2 calls this core rather than polish: the link *is* the product,
 * and until this existed every link already shared unfurled as a bare URL.
 *
 * On Next Step navy and teal, matching the app. The card fronts the same
 * document the viewer opens, so it has to look like the same product: Sora
 * throughout, weight and size carrying the hierarchy, one teal rule under the
 * page count.
 *
 * Everything here is a lookup and a decode. Slack and X abandon a scrape after
 * a couple of seconds, so there is no render, no queue read, and no request
 * back into our own app.
 *
 * Written against Satori, which is not a browser. No `clip-path`, no `grid`, no
 * filters, no `em`; anything with children needs an explicit `display: flex`.
 */

export const runtime = "nodejs";

const STAGE = "#06111E";
const NAVY = "#0A2540";
const NAVY_MID = "#1A4060";
const TEAL = "#00A884";
const PAPER = "#FFFFFF";
const ON_DARK = "#FFFFFF";
const ON_DARK_2 = "#94A3B8";
const MUTED = "rgba(255,255,255,0.45)";

/** One family; hierarchy is weight and size. */
const label = (size: number, weight: 500 | 600, color: string, tracking = 0.1) => ({
  display: "flex" as const,
  fontFamily: "Sora",
  fontWeight: weight,
  fontSize: size,
  letterSpacing: size * tracking,
  textTransform: "uppercase" as const,
  color,
});

/** Whatever host `SITE_URL` names, without the scheme or a trailing slash. */
function host(): string {
  try {
    return new URL(siteUrl()).host;
  } catch {
    return "quire";
  }
}

/**
 * The lockup, shared with the app rather than re-drawn here.
 *
 * The card sits on the dark stage, so it takes the borderless variant — and the
 * mark is deliberately the same component the nav uses, because a logo that
 * drifts between the product and its share cards is worse than no logo.
 */
function Brand() {
  return (
    <div style={{ display: "flex", alignItems: "center", marginBottom: 32 }}>
      <Logo size={38} variant="onNavy" wordmark={21} />
    </div>
  );
}

/**
 * Page count and the host this deployment actually answers on.
 *
 * An underline rather than a filled pill — the one saturated colour on the card
 * is a 1px rule, which is the whole difference between this palette and the one
 * an earlier draft called for.
 */
function Meta({ pages, top = 44 }: { pages: number; top?: number }) {
  // Nothing to say: a locked book reports no page count, and "0 pages" reads as a
  // failed render rather than as discretion.
  if (pages <= 0) return null;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 14, marginTop: top }}>
      {/* A teal pill, the brand's own badge idiom, rather than a rule. */}
      <div
        style={{
          ...label(12, 600, "#fff", 0.05),
          padding: "9px 16px",
          borderRadius: 100,
          background: TEAL,
        }}
      >
        {pages} {pages === 1 ? "page" : "pages"}
      </div>
      {/* The real host, not a hardcoded one. This card is the product's calling
          card and a wrong domain on it is worse than no domain. */}
      <div style={label(12, 500, MUTED, 0.05)}>{host()}</div>
    </div>
  );
}

/** The footer's teal wash, reused as the light behind the book. */
function Glow({ at }: { at: string }) {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        background: `radial-gradient(${at}, rgba(0,168,132,0.16) 0%, transparent 66%)`,
      }}
    />
  );
}

function Sheet({ cover, w, h }: { cover: string | null; w: number; h: number }) {
  return (
    <div
      style={{
        position: "relative",
        display: "flex",
        width: w,
        height: h,
        background: PAPER,
        borderRadius: 12,
        boxShadow: "0 24px 64px rgba(0,0,0,0.5)",
        overflow: "hidden",
      }}
    >
      {cover ? (
        <img src={cover} width={w} height={h} style={{ objectFit: "cover" }} alt="" />
      ) : (
        <div style={{ display: "flex", width: w, height: h, background: "#E8EDF4" }} />
      )}
    </div>
  );
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const slug = bareSlug((await params).slug, "png");
  const book = await getBook(slug);

  // A 404 image is worse than a plain link: a broken thumbnail in a feed reads
  // as a dead product. Unknown slugs get a generic branded card.
  const ready = book?.status === "ready";

  // A protected book gets a card with no cover and no page count.
  //
  // This route is fetched by chat clients, mail servers and crawlers — none of
  // which have the unlock cookie and all of which show the result to whoever
  // pasted the link. Rendering the cover here would put the front page of a
  // private document into every thread it is mentioned in, which is the one place
  // a password is most expected to hold.
  const locked = book ? isProtected(book) : false;
  const manifest = ready && !locked ? await loadManifest(slug) : null;
  const cover = ready && !locked ? await coverDataUrl(slug) : null;
  const fonts = await ogFonts();

  const title = book?.title ?? "Quire";
  // Zero for a locked book: the page count is a fact about the document, and the
  // card renders it as a badge. `manifest` is already null when locked, but
  // `book.pageCount` would have carried it through.
  const pages = locked ? 0 : (manifest?.pageCount ?? book?.pageCount ?? 0);

  // Long titles step down and drop the subtitle rather than overflowing.
  const long = title.length > 44;
  const subtitle = !book
    ? "A document you can read like a book."
    : locked
      ? "Password protected."
      : ready
        ? `A ${pages}-page document you can read like a book.`
        : "Almost ready — this link will open the finished book.";

  const titleSize = long ? 42 : 58;
  const titleStyle = {
    display: "flex",
    fontFamily: "Sora",
    fontWeight: 800,
    fontSize: titleSize,
    // -.03em, matching the brand's h1.
    letterSpacing: titleSize * -0.03,
    lineHeight: 1.07,
    color: PAPER,
  } as const;

  // — state B · landscape source ————————————————————————
  if (ready && isLandscape(manifest)) {
    return new ImageResponse(
      (
        <div
          style={{
            width: 1200,
            height: 630,
            position: "relative",
            overflow: "hidden",
            background: STAGE,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "52px 66px",
          }}
        >
          <Glow at="72% 80% at 50% 34%" />
          <Sheet cover={cover} w={466} h={262} />
          {/* Larger than the portrait card's proportional equivalent: this
              layout has no subtitle competing, and at a 112x59 feed thumbnail
              the title is the first thing to disappear. */}
          <div style={{ ...titleStyle, fontSize: long ? 34 : 46, marginTop: 32 }}>
            {title}
          </div>
          <Meta pages={pages} top={26} />
        </div>
      ),
      {
        width: 1200,
        height: 630,
        fonts,
        // A locked book's card is never cached publicly. It is cheap to render —
        // there is no cover to fetch — and a shared cache holding it would keep
        // handing it out after the password came off, or worse, keep handing out
        // the *unlocked* card it cached before the password went on.
        headers: { "Cache-Control": locked ? "private, no-store" : OG_CACHE },
      },
    );
  }

  // — states A, C and the unknown-slug fallback ————————————
  return new ImageResponse(
    (
      <div
        style={{
          width: 1200,
          height: 630,
          position: "relative",
          overflow: "hidden",
          background: STAGE,
          display: "flex",
        }}
      >
        <Glow at="72% 92% at 26% 44%" />

        <div
          style={{
            position: "relative",
            width: 470,
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {ready ? (
            <>
              {/* A second sheet behind, so it reads as a book rather than a page. */}
              <div
                style={{
                  position: "absolute",
                  display: "flex",
                  width: 270,
                  height: 382,
                  background: NAVY_MID,
                  borderRadius: 12,
                  transform: "rotate(-6deg) translateX(-26px)",
                  boxShadow: "0 26px 50px rgba(0,0,0,0.5)",
                }}
              />
              <Sheet cover={cover} w={290} h={410} />
            </>
          ) : (
            /* State C — still rendering. Never a blank card: a link can be
               shared before page 1 exists. No fold shadow on the dog-ear,
               because Satori has no filters. */
            <div
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                width: 290,
                height: 410,
                background: PAPER,
                borderRadius: 12,
                boxShadow: "0 24px 64px rgba(0,0,0,0.5)",
              }}
            >
              {/* The dog-ear. Not the zero-size border triangle the handoff
                  suggests — Satori does not implement that trick and fills the
                  whole border box, which renders as a solid square. A gradient
                  with a hard stop on the diagonal is the same shape. */}
              <div
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  display: "flex",
                  width: 62,
                  height: 62,
                  background: "linear-gradient(to bottom left, #DDE4ED 50%, transparent 50%)",
                }}
              />
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 70,
                  height: 70,
                  borderRadius: 14,
                  background: "#EEF6F3",
                  fontFamily: "Sora",
                  fontWeight: 700,
                  fontSize: 26,
                  color: TEAL,
                }}
              >
                ↓
              </div>
              <div style={{ ...label(11, 600, "#64748B", 0.1), marginTop: 18 }}>
                {book ? "Rendering" : "Quire"}
              </div>
            </div>
          )}
        </div>

        <div
          style={{
            position: "relative",
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            padding: "0 66px 0 6px",
          }}
        >
          <Brand />
          <div style={titleStyle}>{title}</div>
          {/* A long title has taken the space the subtitle would have used. */}
          {long ? null : (
            <div
              style={{
                display: "flex",
                fontFamily: "Sora",
                fontWeight: 500,
                fontSize: 18,
                lineHeight: 1.7,
                color: ON_DARK_2,
                marginTop: 4,
              }}
            >
              {subtitle}
            </div>
          )}
          {pages > 0 ? <Meta pages={pages} /> : null}
        </div>
      </div>
    ),
    {
      width: 1200,
      height: 630,
      fonts,
      headers: { "Cache-Control": locked ? "private, no-store" : OG_CACHE },
    },
  );
}
