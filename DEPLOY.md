# Deploying

Free tiers throughout, with a paid path that changes environment variables and
nothing else. Everything below is already env-gated: storage picks R2 when its
credentials are set and the filesystem otherwise, and mail sends when
`RESEND_API_KEY` is set and logs otherwise. `npm run preflight` reads the
environment and says what it would do with it, before anything is deployed.

---

## The one hard constraint

**The render worker cannot be serverless.** Rasterising a PDF takes minutes and
hundreds of megabytes, which is exactly why it never runs in a request
(`SPEC.md` §3). Everything else fits anywhere; this one needs a process that
stays up.

That splits the deploy in two:

| Part | What it needs |
|---|---|
| `apps/web` | Any Next.js host. Vercel, Cloudflare, Render, a container (`Dockerfile.web`). |
| `apps/worker` | A persistent process. `Dockerfile.worker` is here for it. |

Both together on one machine, with Postgres and a shared storage volume:

```
docker compose up --build
```

That is the whole product — web, worker, database, and a `migrate` service that
applies the schema once and exits before either long-running process starts.
Working, not hardened: a throwaway database password, no backups, plain HTTP.
Put something that terminates TLS in front of it before it faces anybody.

---

## Free stack

| Piece | Service | Free allowance | Notes |
|---|---|---|---|
| Postgres | **Neon** | 0.5 GB | Autosuspends when idle; first query after a pause is slow. Fine for this. |
| Storage | **Cloudflare R2** | 10 GB, **no egress fees** | The important one. Page images are served on every read, and egress is what makes S3 expensive. |
| Web | **Vercel Hobby** | generous | ⚠️ Hobby is licensed for non-commercial use. This fronts a business, so read Vercel's terms before it earns anything — Cloudflare Pages or Render are alternatives without that clause. |
| Mail | **Resend** | 3,000/month, 100/day | Needs a verified domain. You own `next-stepcoach.com`, so add its DNS records. |
| Worker | **your own machine, for now** | free | See below. |

### The worker on a free tier

There is no good free host for a persistent worker any more — Render charges for
background workers, Fly has no free allowance, Railway is trial credit only.

Two honest options:

1. **Run it locally against the cloud database and R2.** Costs nothing and works
   today: the queue is Postgres (`FOR UPDATE SKIP LOCKED`) and storage is an
   adapter, so the worker does not care where it runs. Uploads render whenever
   your machine is on, and queue while it is not — the upload page already shows
   "still rendering" for exactly this case.

   ```
   DATABASE_URL=<neon url> \
   R2_ACCOUNT_ID=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… R2_BUCKET=… R2_PUBLIC_URL=… \
   npm run start --workspace apps/worker
   ```

2. **Oracle Cloud Always Free** gives a genuinely free persistent ARM VM. More
   setup, no time limit. `Dockerfile.worker` runs there unchanged.

Move to Fly or Railway when it is worth paying for — the only change is where the
container runs.

---

## Environment variables

Set these on **both** the web app and the worker unless noted. The two must
agree about storage, or the worker writes pages the app cannot find.

```
# Required
DATABASE_URL=postgresql://…               # Neon, with ?sslmode=require
SITE_URL=https://flipbook.example.com     # web only. Absolute origin for share
                                          # links, OG tags and embed codes.

# Storage — all four credentials, or none of them (then it falls back to disk).
# Half-configured is refused at boot rather than served wrong: a typo in one name
# used to mean the worker wrote pages to a local disk the web app never looked at.
R2_ACCOUNT_ID=…
R2_ACCESS_KEY_ID=…
R2_SECRET_ACCESS_KEY=…
R2_BUCKET=flipbook
R2_PUBLIC_URL=https://assets.example.com  # the bucket's public hostname.
                                          # Required unless R2_PRIVATE is set.

# Serve every asset through the app instead of from the bucket's own hostname.
# This is what makes a book password a gate rather than a sign — see below. It
# costs a hop per asset and the egress R2 would otherwise have given away, so it
# is a deliberate trade and not the default. Baked into the CSP at build time:
# changing it needs a rebuild, not a restart.
R2_PRIVATE=1

# Offer the uploaded PDF to readers by default. Off unless set, because anyone
# can upload here without an account and the original file is the one that can
# carry a payload. An owner turns it on per book in the editor either way.
DEFAULT_DOWNLOAD=false

# Mail — optional. Without it, sign-in links are logged, not sent.
RESEND_API_KEY=…
MAIL_FROM=Quire <noreply@next-stepcoach.com>

# The landing page's "See an example". Omit and the button is hidden — which is
# what you want until there is a book you are happy to show the world.
EXAMPLE_SLUG=

# Tuning — optional
WORKER_POLL_MS=1000                       # queue poll interval
WORKER_SWEEP_MS=900000                    # how often expired books are deleted
WORKER_RENDER_DEADLINE_MS=720000          # abandon one render after 12 minutes. Must stay
                                          # under the queue's 15-minute lock, or a hung job
                                          # is re-claimed and rendered twice at once.
```

`NODE_ENV=production` is set by the host. It matters here: it stops the schema
being altered on boot, and it stops the sign-in link being returned in the API
response.

---

## First deploy

```
# 0. Check the environment before anything is provisioned against it.
npm run preflight

# 1. Provision Postgres and the R2 bucket, then apply the schema once.
DATABASE_URL=<neon url> npm run db:migrate

# 2. Build and deploy the web app with the vars above.
npm run build

# 3. Start the worker with the same DATABASE_URL and R2 vars.
npm run start --workspace apps/worker

# 4. Prove it serves, against the deployed origin.
npm run smoke -- --url https://quire.example.com
```

`db:migrate` is idempotent — every statement is `IF NOT EXISTS`. Run it again
after any release that adds a table or a column.

**`npm run preflight`** reads the environment and nothing else — no database, no
bucket, no network — so it can be run against a host's variables before anything
is deployed to them. It fails on what will serve something wrong (a
half-configured bucket, `SITE_URL` unset or not https, a render deadline longer
than the queue's lock) and warns about what is merely a choice.

**`npm run smoke`** is the counterpart, and it needs something running: ten
requests against a production build, each asserting something that has been wrong
before — the health probe's own verdict on the database and the bucket, the
security headers, and the one inversion that breaks every embed on the internet
(`/embed/*` must be framable by anybody; everything else must refuse). It
declines to run against a dev server, whose headers and code are not the ones
being deployed. With no `--url` it starts `npm start` on :3001 itself.

---

## Before it is public

Done:

- **Reader emails can be collected**, and deleted. `leads` is the only table
  holding anything personal, so it is deliberately thin: a name, an address, a
  referring host, a timestamp. It is kept apart from `book_events`, which stays
  anonymous by design — merging them would quietly turn the analytics into
  personal data. The owner can export to CSV and delete the lot.
- **A document can be replaced without changing its link.** `POST
  /api/books/<slug>/replace` re-renders in place: slug, title, theme, logo,
  password and reader analytics all survive; only the pages change. It draws on
  the same upload quota, because it costs the same.
- **Books can be deleted.** `DELETE /api/books/<slug>`, owner-gated, storage
  before the row. Previously the only exit was expiry — seven days for an
  anonymous upload and never for a claimed one.
- **Mutations are owner-gated.** A claimed book returns 403 to anyone but its
  owner for re-theming and for analytics; reading stays open to everyone with the
  link, which is what the claim screen promises.
- **Uploads are throttled** — 12 per workspace per hour, 120 globally, counted in
  Postgres so it holds across instances.
- **Expired books are deleted**, assets first. Unclaimed only.
- **No DDL on boot** in production.

**Password-protected books need proxied assets, and now there is a mode for it.**
The gate covers the page, the embed, the manifest, the OG card and `/assets/*` —
verified by trying each bypass, including the direct storage URL for a page, which
returned 200 until the check was added. But `/assets/*` is only reached when the
app is serving storage: with `R2_PUBLIC_URL` alone, page images come from R2 on its
own domain, where this app cannot check a cookie, and a password protects the page
but not the pages.

**Set `R2_PRIVATE=1` if passwords have to hold.** The bucket still stores every
byte and stops serving them: asset URLs address this app, which checks the cookie
before reading the object. Keep the bucket non-public when you do, since the mode
stops this app linking to it and cannot stop anyone who already has a URL. The cost
is a hop per asset and the egress R2 was giving away free, which is why it is a
setting and not the default — a catalogue nobody locks should stay on the fast
path.

**The email gate comes in two flavours, and one is weaker.** *Before the book opens*
is a wall; *after a few pages* lets somebody read a little first, which converts
better and is kinder — a reader who has seen three pages knows what they are giving
an address for. It is also the weaker of the two, because by then they have read
three pages. That is the trade, made deliberately.

**Either way it is a request, not a lock.** Pages stay on public URLs, so anyone
determined reads the book without giving an address. That is the same posture the
reference product has, and the form says as much to the reader. If you need it to
actually hold, use a password — that one gates the assets.

Still open, and worth knowing before you point a domain at it:

- ~~Failed renders cannot be retried.~~ Fixed: a failed book now shows its
  worker error to its owner with **Try again** and **Replace the PDF**, and the
  editor no longer redirects away from a book that has not rendered — which was
  why the books most in need of an owner screen had none.
- **Abuse handling is partial.** Two operational limits now exist, and both were
  verified rather than assumed:

  - **`MAX_PAGES` (1500), refused before rendering.** Bytes are a poor proxy for
    cost — a synthetic 1,600-page fixture is **733 KB**, 0.6% of the upload limit,
    and would have rendered 1,600 pages at up to `MAX_MASTER_PIXELS` each. Checked
    on sheets first, then again after spread splitting, because cutting a print
    export doubles the count.
  - **`WORKER_RENDER_DEADLINE_MS` (12 minutes).** Deliberately under the queue's
    15-minute lock. Without it a job that never finishes keeps its lock only until
    the timeout, after which another worker claims the same book and renders it
    *again* — so a document pathological enough to hang recruited every worker in
    turn rather than occupying one. Now it fails once, with a message the owner
    reads, and retries on the existing backoff before the book is marked failed.

  - **`controls.download` now defaults to off**, and the control withdraws the file
    rather than hiding a button. It used to hide the button while the manifest went
    on publishing `pdfUrl` beside it — and the manifest is public for an open book,
    so "downloads off" meant the document was one JSON fetch away. The source is
    still *stored* either way, because re-rendering and replacing both read it back;
    what the control decides is whether anything hands it out. `DEFAULT_DOWNLOAD=true`
    restores the old default for an install whose uploads are all trusted.

  Still absent: **no virus scanning**, and **no content reporting**.

  **And one that is open: the stored source PDF sits at a key derived from the public
  slug** — `books/<slug>/source.pdf`. With a public bucket, anyone holding a share
  link can fetch the original by construction, whatever the download control says,
  because R2 answers before this app is consulted. `R2_PRIVATE=1` closes it, and so
  would keying the source per book, which is a schema change and a change to six call
  sites rather than a setting. Until one of those: a public bucket means the uploaded
  file is public.
- **`ensureSchema` is the only migration story.** It adds; it never alters or
  drops. A change that needs a column *changed* will need a real migration tool.
- ~~Sessions never rotate.~~ Fixed: a token older than 12 hours is replaced the
  next time the nav asks "who am I?", which is every page load. A stolen cookie
  stops working the next time the real browser opens a page, and the expiry slides
  at the same time so an active user is never logged out on the thirtieth day.
- ~~The unlock rate limit is per instance.~~ Fixed: it is counted in Postgres, like
  the upload quota, so eight attempts a minute is eight for the deployment rather
  than eight for each instance of it — the ceiling used to loosen exactly when a
  deploy grew enough to need it. Still keyed per client, so one guesser cannot lock
  out a book's real readers, and the password box and the email form now count
  separately: they shared a bucket, so eight lead submissions jammed the password.
  It fails open if the count cannot be read, because a degraded database should not
  become a total outage of the books it protects — scrypt's ~50ms per attempt is
  what actually bounds a determined attacker, and that is unaffected.
- **A CDN may keep a protected book's old OG card.** New responses are
  `private, no-store`, but a card cached before the password went on can survive
  until `s-maxage` expires.

---

## Costs when the free tiers run out

Roughly, in the order they will bite:

1. **Neon** — 0.5 GB is thousands of books' worth of rows, but the autosuspend
   cold start is the first thing you will actually notice.
2. **R2** — 10 GB is around 1,500 rendered documents at current sizes. Zero
   egress is what keeps this cheap; do not swap R2 for S3 without pricing the
   reads.
3. **A worker host** — the first thing genuinely worth paying for, because it is
   the difference between "renders when my laptop is open" and "renders".
