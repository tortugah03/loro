# Loro lessons — learn by building 🦜

*One entry per milestone. Read the code files in the order taught here;
every lesson ends with an exercise that changes real behavior.*

## Lesson 1 — anatomy of a web app (Milestone 1: paste → listen → highlight)

A web app is three files having a conversation:

- **`index.html` — the bones.** Everything the app *is* (a text box, a reading
  surface, a player bar) exists here as a named element. Notice the pattern:
  `id="play-btn"` names a bone so the brain can find it.
- **`src/style.css` — the clothes.** Never says *what happens*, only *what
  things look like*. The whole highlight feature is one line of CSS:
  `#reader span.speaking { background: var(--highlight) }` — the brain just
  decides who wears the `speaking` class.
- **`src/main.js` — the brain.** Read it top to bottom, it's one story:
  text → sentences → audio → play + highlight. Three ideas to notice:
  1. **State** (the variables up top): what the app remembers between clicks.
  2. **`Intl.Segmenter`**: the browser's built-in sentence splitter. Good —
     but not perfect: Jester *tested* it and it emits "Dr. " as its own
     sentence. That's why `splitSentences()` glues abbreviation fragments onto
     the next segment. Lesson inside the lesson: don't repeat a library's
     marketing — run the two-line experiment.
  3. **The prefetch trick** in `playFrom()`: while sentence *n* plays, sentence
     *n+1* is already being synthesized. That's why the voice never stutters.
     (Same trick Netflix uses with the next episode.)

**What's WebAssembly here?** Piper is C++/onnx code. WASM is the trick that
lets a browser run it at near-native speed. Your voice (`en_US-lessac-medium`,
the bake-off winner) downloads once (~64 MB) into **OPFS** — a private file
drawer each website has on your device — and afterwards **synthesis** is 100%
local. (Careful with the bigger claim: the *page itself* still comes from the
server on every visit until Milestone 3's service worker caches it. True
airplane mode is earned there, not here — Jester made us say this precisely.)

**What's Vite?** Two jobs: a dev server (`npm run dev` — edit a file, browser
updates instantly) and a bundler (`npm run build` — squashes everything into
`dist/`, the folder you can host anywhere).

**Run it:**
```bash
cd ~/projects/loro && npm run dev
# then open the URL it prints, paste text, Load, Play
```

**Exercise 1 (clothes):** in `style.css`, change `--highlight` to a color you
like better. Save while `npm run dev` runs — watch the browser update itself.

**Exercise 2 (brain, harder):** in `main.js`, `SPEEDS` is `[1, 1.5, 2, 3]`.
Speechify goes to 4.5×. Make Loro match. One line — but *find* it yourself.

**Coming milestones:** 2 = load real files (PDF via pdf.js, EPUB via epub.js) ·
3 = PWA (installable icon + service worker = true offline) · 4 = onto the
iPhone · 5 = word-level highlighting (timing estimation inside sentences).

## Lesson 2 — the silence bug + real files (Milestone 2)

### Part A: how we found the silence bug (this is the real lesson)

Loro made no sound. We did NOT stare at the code guessing — we made the app
tell us. A script drove Loro in a **headless browser** (a browser with no
window), clicked the buttons a user would click, and recorded every console
message. The confession, verbatim:

```
[reqfail] https://cdnjs.cloudflare.com/.../ort-wasm-simd-threaded.jsep.mjs
[pageerror] no available backend found
```

The TTS library was quietly fetching its WASM engine **from a CDN on the
internet** — the URL was dead, so synthesis crashed before the first byte of
audio. Three lessons in one bug:

1. **An "offline" app must own every file it runs.** Fix: all six WASM files
   now live in `public/wasm/` (57 MB), and a `TtsSession` is created with
   `wasmPaths` pointing at OUR server. The CDN is gone. (`public/` is Vite's
   "serve these files exactly as-is" folder.)
2. **Silent failure is a bug in itself.** The error died invisibly in the
   console while the UI said nothing. New rule in `showError()`: anything that
   breaks shows up red in the status bar. You should never have to wonder.
3. **Reproduce > guess.** The headless-browser test script was promoted into
   the repo — `test/drive.mjs`, run with `npm run test:drive` — Loro's first
   automated test. It builds the app, starts its own server on its own port,
   drives it in a **fresh browser profile** every run, and fails on any
   console error. (The fresh profile is the point: it caught a bug a warm
   profile had been hiding — see Lesson 3.)

### Part B: what's new in the app

- **📄 Open file** (.pdf, .txt, .md). The interesting one is PDF: a PDF is not
  text — it's thousands of tiny positioned fragments ("draw 'Hel' at x,y").
  `pdf.js` (Mozilla's library, the one inside Firefox) hands us the fragments
  and we stitch them back into sentences. It runs in a **worker thread** — a
  background helper — so a 300-page book can't freeze the page.
- **The unlock trick** (`unlockAudio()`): phones only allow sound that starts
  *inside* a user's tap, and synthesis takes longer than the grace period. So
  the first tap immediately plays a 48-byte silent WAV we build by hand in JS —
  which "blesses" the audio element for everything after. iPhones demand this;
  we're ready before we ever get there.

**Exercise 3 (detective):** open the app, press F12 → Console tab. Load a PDF
and watch pdf.js work. Errors, if they ever come, live here — this panel is
where web developers actually spend their days.

**Exercise 4 (brain):** make Loro also accept `.text` files (the rare cousin
of `.txt`). Trick question, deliberately: read `openFile()` and figure out how
many *code* changes that needs in `main.js`. The answer is **zero** — every
non-PDF file already flows through `file.text()`. The only real change is the
`accept` attribute in `index.html`. Knowing *why* nothing else is needed is
the exercise.

## Lesson 3 — the second bug, and what an auditor is for (Milestone 2.5)

### The missing `await` (a bug in someone ELSE'S library)

The promoted drive test failed on a fresh profile with a corrupt-model error —
while the same build worked in a warm profile. The difference WAS the bug:
inside the TTS library, `download()` does `writeBlob(url, await fetchBlob(url))`
— it awaits the *fetch* but fires the file *write* without awaiting it. So
"download finished" resolves while 63 MB are still flushing to OPFS; read the
model too soon and the engine dies. A warm profile (voice already stored)
never touches that path, which is why the throwaway test never saw it.
Fix: Loro's own `downloadVoice()` — same download, plus the forgotten `await`
(`await writable.close()`). One word. Real software breaks on single words.

### Then we hired a critic

The lab's tester agent (Jester) audited Loro and found what we'd missed:
**three race conditions reachable by ordinary clicks** — two reading loops
alive at once (click a sentence mid-playback), a second 63 MB download if you
click Play while the first is downloading, and a loop surviving into freshly
loaded text. The fix is one idea, worth keeping forever:

- **The generation token.** A boolean (`playing`) can't police concurrency:
  two loops can both read `true`. Instead every loop takes a ticket
  (`const gen = ++generation`), anything that should kill playback bumps the
  counter, and after every `await` the loop checks its ticket — stale means
  exit quietly. Async code changes the world *between* your lines; re-check
  after every wait.
- **Single-flight** (`ensureVoice`): cache the *promise* of work, not the
  result — every caller joins the one in-flight download instead of starting
  another. The sentence prefetch got the same treatment.
- Design note, so it reads as intent: pause keeps your place but resume
  restarts the current *sentence* (not mid-word) — simpler, and it sounds fine.

**Milestone 3 checklist item (from the audit):** the library's dead-CDN
defaults are still dormant in the bundle; any future `TtsSession.create`
missing `wasmPaths` would quietly reach for the internet again. The drive
test's `requestfailed` listener is the tripwire — keep it.

**Exercise 5 (eyes):** in `main.js`, count the `generation !== gen` checks in
`playFrom()` and explain to yourself why *each one* sits exactly where it does
— what world-change is it guarding against? There are no decorative ones.

## Lesson 4 — becoming an app: the PWA (Milestone 3)

Loro is now installable and truly offline. Three papers made it real:

- **The manifest** (`public/manifest.webmanifest`) — the app's passport. Name,
  icon, colors, and `"display": "standalone"` (open fullscreen, no browser
  bar). This is what turns "a website you bookmarked" into "an app."
- **The icons** (`public/icons/`, generated by `scripts/make-icons.mjs`) — we
  had no design tools, so we rendered the 🦜 emoji on Loro's orange in a
  headless browser and screenshotted it at each size. iOS uses
  `apple-touch-icon.png` (180px) specifically.
- **The service worker** (`public/sw.js`) — the star. It's a small program the
  browser keeps running *beside* the page, and it intercepts every request the
  app makes. Read it — it's ~40 lines with two rules:
  - **the page itself**: network-first (freshest build when online, cached copy
    when offline);
  - **assets** (JS/CSS/WASM/icons): cache-first, and it *learns* — anything it
    fetches, it copies into the cache on the way through. That's why the 26 MB
    WASM engine is offline after your first read-aloud, without us listing it
    anywhere.

**Why the fuss about "PROD only"?** The SW is registered only in the *built*
app (`import.meta.env.PROD`), never in `npm run dev` — a cache doorman during
development would keep serving you yesterday's code. Dev = no doorman; the real
app = doorman.

**How it lands on your iPhone (Milestone 4 preview):** serve `dist/` over HTTPS
(iOS only trusts secure pages with service workers), open it in Safari, Share →
**Add to Home Screen**. First visit downloads the shell + engine (~57 MB) into
the phone and the voice (~64 MB) into OPFS. After that: airplane mode, tap the
parrot, load a PDF from Files, it reads. The `🔁` button is the safety net —
if the phone ever evicts the voice under storage pressure, it re-downloads
cleanly.

**Proving offline for real — the litmus in `test/drive.mjs`:** the test now
reads once (to warm the cache through the doorman), then flips Chromium to
**offline mode**, reloads with the network fully cut, and reads *again*. If any
asset had secretly needed the internet, the reload would fail — the parrot
speaking with the network unplugged is the proof. Notice the `offline` flag:
while offline, the service worker's network-first *attempt* is supposed to fail
before it falls back to cache, so the test stops counting network failures as
bugs during that phase. Knowing which failures are expected is half of testing.

**Exercise 6 (the real thing):** run `npm run build && npm run preview`, open
the printed URL in your desktop browser, press F12 → Application tab →
Service Workers. Watch Loro's doorman appear. Then check the "Offline" box in
that panel and reload — the app keeps working. You just saw what your iPhone
will do on a plane.

## Lesson 5 — the platform bites back: iPhone-only bugs (Milestone 4)

Loro went live, and two bugs appeared that **only existed on iPhone** — the
desktop and the tests were all green. This is the real lesson of shipping to a
platform you can't run locally: *"works on my machine" is not "works."*

**Bug 1 — the voice wouldn't download ("No graph in protobuf").** iOS Safari
stores files with a *different* API than Chrome. Our downloader used
`createWritable()`, which Safari supports late and flakily; the reliable OPFS
write API on Safari (since 2021) is `createSyncAccessHandle()`, and it must run
in a **Web Worker**. See `src/voice-worker.js`. We also added a *size check*
(`voiceHealthy()`): the old code trusted that "a file exists," so a half-written
model was never re-fetched — it failed forever. Now, too-small = re-download.

**Bug 2 — files wouldn't load.** Two iOS quirks at once:
- A `display:none` file input (the `hidden` attribute) can't be opened by a JS
  `.click()` on iOS. Fix: a real `<label for="file-input">` opens the picker
  *natively*, and the input is hidden with `.visually-hidden` (still rendered).
- A narrow `accept` list makes iOS **grey out** files it can't type — `.md`
  especially. Fix: broaden it, including `text/*`.

**How we fixed bugs we couldn't reproduce:** no Mac, and Arch can't run WebKit
(ICU version clash). So we (a) reproduced everything *reproducible* in Chromium
to prove the parsing/logic was fine and isolate the bug to "iOS-only," (b)
applied the known-correct iOS patterns, (c) shipped **visible on-screen errors**
so the phone itself reported what happened, and (d) added the missing regression
test. The file-load bug shipped because `test/drive.mjs` only ever *pasted*
text — it never loaded a file. It does now (`test/fixtures/`). **A feature with
no test is a feature waiting to break silently.**

**Exercise 7 (platform empathy):** open Loro on your iPhone AND your desktop
browser, side by side. Same code, same URL. Notice they can behave differently —
that gap is where the hardest bugs live, and why we test on the real thing.
