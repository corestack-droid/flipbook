# Running it locally

Nothing here is deployed. There is no remote, no hosting account, no cloud
storage and no mail provider configured — the app runs entirely on this machine,
against a local Postgres and a folder on disk.

```
npm run local
```

That builds the viewer bundle, then starts **both** processes and prefixes their
output. Ctrl-C stops both. Then open <http://localhost:3000>.

---

## Why two processes

This is the one thing worth knowing before testing, because the failure looks like
a bug and isn't:

| | |
|---|---|
| **web** | serves pages, handles uploads, themes, sharing |
| **worker** | rasterises PDFs into page images |

**Without the worker, an upload sits at "pending" for ever.** The app is fine; the
queue simply has nobody reading it. `npm run local` runs both so this cannot
happen by accident, and if either one exits it stops the other — a half-running
stack fails in ways that look like broken code.

Run them separately if you prefer two terminals:

```
npm run dev       # web only
npm run worker    # worker only
```

---

## Where the data is

```
database   postgresql://localhost:5432/flipbook
storage    ./.data/storage
```

Both are pinned by the npm scripts rather than inherited from your shell. That is
deliberate: `DATABASE_URL` exported in a shell profile would otherwise pull local
development onto whatever database it names. If you need a different one, set
`FLIPBOOK_DATABASE_URL`.

Uploaded PDFs, rendered pages and manifests all live under `.data/storage`.
Deleting that folder resets storage but leaves the rows behind — use the
dashboard's **Delete** to remove a book properly, which clears both.

First time on a new machine:

```
npm run db:create
npm run db:migrate
```

---

## Editing the viewer

The viewer is a separate bundle, not part of the Next build. After changing
anything in `packages/viewer` or `packages/fold`:

```
npm run viewer
```

`npm run dev` copies the bundle on start but does not rebuild it, so without this
the browser keeps serving the previous one — which reads as "my change did
nothing".

---

## Two ways to run the web app

| | |
|---|---|
| `npm run local` | development: hot reload, readable errors, slower pages |
| `npm run build` then `npm run start` | production build: what a deploy would serve |

Use the first for building, the second when judging performance or how something
actually looks — the development server adds overhead that a real page turn does
not have.

---

## What is not wired up

Absent, and absent on purpose until you decide to deploy:

- **Cloud storage.** No `R2_*` variables, so files go to disk.
- **Mail.** No `RESEND_API_KEY`, so sign-in links are printed to the worker log
  instead of emailed — which is enough to sign in locally. Look for
  `[auth] login link for …`.
- **A public URL.** `SITE_URL` is unset, so share links, QR codes and embed
  snippets all point at `localhost:3000`. They work here and nowhere else.

One local setting worth knowing about: `apps/web/.env.local` holds `EXAMPLE_SLUG`,
the book the landing page offers as *See an example*. Unset, the button simply does
not appear — better than guessing at a book, which on a real deployment would
eventually put somebody's private document on the front page.

Note that Next reads `.env` files from **`apps/web/`**, not the monorepo root. A
value put in `./.env` at the top level is never seen by the app.

See `DEPLOY.md` when that changes. Nothing in it runs on its own.
