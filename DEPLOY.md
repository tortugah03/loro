# Deploying Loro to the world (and onto your iPhone) 🦜

Loro is just static files (`dist/`), so hosting is easy. The paved path is
**Cloudflare Pages** — free, real HTTPS, root domain (`loro.pages.dev`), and it
serves `.wasm` with the right type automatically. iOS *requires* HTTPS before it
will install a service worker, which is why we don't just use a home-Wi-Fi IP.

## What only you can do (accounts + the trigger to publish)

1. **Make a free Cloudflare account** at https://dash.cloudflare.com/sign-up
   (email + password; no card).

## Then, from this folder (`~/projects/loro`)

Run these in the session prompt with the `!` prefix so the output lands here:

```bash
! npm run build                    # produce a fresh dist/
! npx wrangler login               # opens a browser — approve once
! npx wrangler pages deploy dist --project-name=loro --branch=main --commit-dirty=true
```

The last command prints your live URL (e.g. `https://loro.pages.dev`). That URL
is the whole app — send it to anyone; each person's reading stays on their own
device.

> ⚠️ **The `--branch=main` is not optional — it cost us an hour on 2026-07-20.**
> This project's **production branch is `main`**. When you run `wrangler pages
> deploy` from inside a git repo, wrangler quietly uses your *local git branch*
> as the deploy branch. Our local branch is `master`, so a plain deploy lands as
> a **Preview** (`master.loro-7n4.pages.dev`) and the real URL
> (`loro-7n4.pages.dev`) keeps serving the OLD build — the app looks unchanged
> even though the deploy "succeeded." Always pass `--branch=main` to publish to
> production. To check where a build actually went:
> `npx wrangler pages deployment list --project-name=loro` — look for
> `Environment: Production`. To confirm what's live from the outside:
> `curl -s https://loro-7n4.pages.dev/ | grep -o 'index-[A-Za-z0-9_-]*\.js'`
> and compare the hash to your latest `dist/`.

## Onto the iPhone

1. Open the URL in **Safari** (must be Safari for Add-to-Home-Screen to install
   the app properly — not Chrome on iOS).
2. Tap **Share** → **Add to Home Screen** → Add.
3. Open Loro from the new icon. First run downloads the voice (~64 MB, once).
4. After that: **airplane mode, tap the 🦜, load a PDF from Files, it reads.**
   If the voice ever gets evicted under storage pressure, the `🔁` button
   re-downloads it.

## Updating later

Re-run the three commands above (**keep `--branch=main`**). Cloudflare gives
visitors the new build; the service worker's network-first page rule means they
pick it up on next open. If a phone seems stuck on the old version, fully close
the app/tab and reopen it while online.

## Note on the alternative (GitHub Pages)

Works too, but it serves from a **subpath** (`you.github.io/loro/`), which would
break Loro's root-relative paths (`/wasm/`, `/sw.js`, the manifest scope). If you
ever want that road, we'd set Vite's `base` and rewrite the service-worker scope
first. Cloudflare's root domain avoids all of it.
