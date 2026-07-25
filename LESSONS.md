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

## Lesson 6 — the bug that took a research agent (the iPhone PDF saga)

PDFs loaded on desktop but threw `undefined is not a function` on the iPhone.
This one took **five wrong fixes** before the right one — and the wrong turns
are the lesson.

**What I tried and why each failed:**
1. *Switch to pdf.js "legacy" build* — legacy only transpiles new **syntax**
   into old syntax. It does nothing for missing **browser features**. Wrong tool.
2. *Polyfill `Promise.withResolvers`* — a real missing-API pattern, but the
   wrong API: iOS 18.6 already has it. I pattern-matched instead of confirming.
3. *Blame the file being too big, the file picker, the worker MIME* — guesses,
   each cheap to disprove, none the cause.

**How it actually got solved — two moves that should've come first:**
- **Research the exact error string.** A research agent searched the pdf.js bug
  tracker and found the pattern: pdf.js uses `for await (const x of stream)`,
  and **WebKit/Safari has never implemented async iteration of `ReadableStream`**
  — not on any iPhone, ever, including the newest iOS. Chrome and Firefox added
  it years ago; Apple didn't. That single fact explains every symptom at once.
- **Turn the unreachable device into the instrument.** We couldn't run Safari on
  the Linux dev machine, so we shipped a *diagnostic build*: un-minified, with an
  on-screen panel that printed the full error + stack. Dani read it back:
  `undefined is not a function (near '...value of readableStream...')` — the
  smoking gun, `for await (value of readableStream)`, verbatim.

**The fix** (`src/polyfills.js`): a ~12-line shim that adds
`ReadableStream.prototype[Symbol.asyncIterator]`, loaded before pdf.js in **both**
the main thread and the worker. It's guarded (`if (!...asyncIterator)`), so on
browsers that already have it, it does nothing.

**The meta-lesson — the order was backwards.** When a bug only happens on a
platform you can't run, the *first* two moves are: (1) get the real error off the
real device (instrument it), and (2) research that exact error — someone has
almost certainly hit it. Guessing fixes is the slow path; I did five of them.
Do the research and the instrumentation first. That's the whole lesson.

**Exercise 8 (read the shim):** open `src/polyfills.js` and read the
ReadableStream block. Why does it define `.values()` AND assign it to
`[Symbol.asyncIterator]`? (Hint: `for await...of` looks up `[Symbol.asyncIterator]`;
`.values()` is the public name for the same thing.) You are looking at the exact
code that makes every iPhone in the world able to read a PDF in this app.

## Lesson 7 — nice files, EPUB, and finding the *right* order (books milestone)

Two things happened here: we made loaded files look like real documents
(headings, paragraphs, lists — not a wall of text), and we added **EPUB** so Loro
reads whole books. The lesson isn't the features — it's how we **ordered** them.

**Find the shared shape before you build.** The naive plan was "add markdown
rendering, then add epub." But look at what those formats actually are:

```
.md    →  markdownToHtml()  ─┐
.epub  →  unzip chapters     ┼─→  domToBlocks()  →  renderBlocks()  →  the reader
.txt   →  textToBlocks()    ─┘        (HTML)          (blocks)
.pdf   →  extractText → textToBlocks ─┘
```

An `.epub` is a **ZIP of HTML chapters**; markdown **compiles to HTML**. Both end
up as HTML. So instead of two separate features, we found ONE keystone — a "block
model" (`{ tag, text }`) with a single renderer — and made every format a short
*pipe* into it. That reordered the work into **A** (the renderer), **B** (markdown
→ it), **C** (epub → it). Because of that, EPUB was ~40 lines: it reused the exact
`domToBlocks` markdown already needed and the exact `renderBlocks` plain text
already used. **When two tasks feel separate, look for the shape they share —
building that shape once is the whole game.**

Two more things worth keeping:
- **Read-aloud apps normalise inline styling on purpose.** We keep *structure*
  (headings/lists/paragraphs — that helps reading and navigation) but flatten
  bold/italic to clean words. Highlighting works on sentences; fighting to keep
  every `<strong>` inside a sentence span buys nothing for a reader and costs a
  lot of complexity. Knowing what NOT to build is a skill.
- **Parse untrusted files safely by construction.** A stranger's `.md` or `.epub`
  could contain `<script>`. We never `innerHTML` their bytes — `DOMParser` never
  runs scripts, and `domToBlocks` only reads `.textContent`. Safe because of *how*
  we read it, not because we trust the file.

**And the bug that wasted an hour: the deploy that "succeeded" but changed
nothing.** After shipping, Dani said "everything looks the same." It wasn't a
code bug — `wrangler pages deploy`, run inside a git repo, silently used our local
branch `master` as the deploy branch. This project's **production branch is
`main`**, so the deploy became a *Preview* and the real URL kept serving the old
build. The tell: a "Success!" message and an unchanged app. The fix:
`--branch=main`. The method that found it (straight from the debugging playbook):
**observe the real thing, don't guess** — we `curl`ed the production URL and the
deploy URL side by side and *saw* two different JS bundle hashes. See `DEPLOY.md`
for the guardrail.

**Exercise 9 (add a format):** FictionBook (`.fb2`) is just XML with
`<section>`/`<p>`/`<title>` tags. Sketch how you'd add it. (Answer: one more
branch in `openFile` that parses the XML and maps its tags to our blocks — you do
**not** touch `renderBlocks`. That's the payoff of the block model.)

## Lesson 8 — word-by-word highlighting (the last Speechify touch)

The goal: light up each **word** as it's spoken, not just the sentence. The
catch: Piper hands us a finished audio clip per sentence with **no per-word
timestamps** — the exact thing we'd need. The browser's own voice (Web Speech)
*does* fire word `boundary` events, but it isn't reliable offline on iPhone —
which is why we chose Piper. So the data doesn't exist. What now?

**We estimate.** `estimateWordTimings()` shares a clip's duration among its words,
weighted by how long each takes to say — a cheap, surprisingly good weight is the
syllable count (≈ groups of vowels). That gives each word a `[start, end)` slice.
Then a `requestAnimationFrame` loop (~60×/sec) reads `player.currentTime` and
lights the word whose slice contains it. Two levels, like Speechify: the sentence
keeps a soft background, the current word gets a bright one.

**The wisdom is in accepting the estimate.** Perfect word timing would need data
Piper won't give — or "forced alignment," a rabbit hole into the model's guts. A
*good-enough* estimate that needs nothing extra beats a perfect one you can't
have. Knowing when "good enough" is the wise answer — not a compromise — is a
senior instinct. (It's the same instinct as Lesson 7's "know what NOT to build.")

Two engineering notes worth keeping:
- The **same generation token** that governs play/pause/stop cancels this loop
  too. One mechanism for every concurrent loop — no new race to reason about.
- `currentTime` is *media time*, so the estimate stays correct at any speed: at
  2×, currentTime advances twice as fast, and the timings are in the same units.

**Exercise 10 (tighten it — or decide not to):** Piper pauses at commas and
periods, so a word before punctuation actually holds a beat longer than its
syllables suggest. Add a little weight for trailing punctuation and see if the
highlight tracks tighter. Then the honest counter-exercise: measure whether it
was already good enough that the extra code isn't worth it. Sometimes the wise
result of an experiment is "ship what we had."

## Lesson 9 — tuning the sync, and the wisdom of stopping

We chased word-sync from "good" to "great," and every step was earned by
*measuring*, not guessing:

- **Read the waveform, not just the text.** The syllable estimate had a ceiling.
  So we decoded each clip and found where speech actually is — real Piper clips
  are ~20% silence (leading padding + comma/period pauses). Placing words on the
  *speech* (holding through the pauses) beat any text-only guess. The data was in
  the audio the whole time.
- **Finer isn't automatically better.** We tried detecting smaller pauses; the
  measurement caught it *over-splitting* on stop-consonants (the hard "p" in
  "parrot" faked a 60ms pause). We dialed it back. "Tried it, the data said no"
  is a real result.
- **A consistent lag is just an offset.** The highlight trailed the voice by a
  fixed amount, so we added a look-ahead and let the user tune it by ear
  (`?lead=`). 150 ms nailed the iPhone.
- **Don't trust a clock that lies.** iOS's `currentTime` freezes at 0 on the
  first cold clip, then jumps — sticking the highlight on word 1, then leaping it
  to the end. Fix: run our own wall-clock timer, and only re-sync to
  `currentTime` when it *agrees* with us (i.e. when it's actually ticking).

**Instrument the thing you can't see — twice.** On the iPhone (which we can't run
here) we shipped a URL-gated on-screen readout (`?diag=1`: pos/ct/word/fps/src);
Dani read it back and it proved the audio analysis runs on iOS and caught the
`currentTime` freeze. On the desktop we drove his *actual* Chromium and recorded
the timeline — which caught the real monster: **`fps=0` for 2.3 seconds.** The
whole main thread was freezing.

**The one root cause under everything.** The voice engine synthesizes the *next*
sentence on the **main thread**, so building it freezes the highlight for as long
as it takes. That single fact explained *all* the ghosts: the "stuck first read"
(nothing cached yet), why "pause+play fixes it" (cached = no synthesis = no
freeze), and why it's "worse with files" (long sentences take longer to build).
One cause, many symptoms — chase the mechanism, not each symptom.

**And then we stopped.** The real fix — moving synthesis into a Web Worker — is
correct but big, and risky to a build we fought hard to get working on iOS. The
*mission* was: works on the iPhone, offline, reads files aloud with highlighting.
It does. Ripping out the working engine to polish desktop sync would trade a sure
thing for a corner that isn't the goal. So we documented the cause and the fix,
and shipped what works. **Knowing when to stop is the same muscle as knowing what
to build.**

**Exercise 11 (someday, if ever):** move `session.predict()` into a Web Worker
so synthesis never blocks the main thread. That kills the whole family of
freezes — on every platform, first play or tenth. It's written down here on
purpose: a known cause with a known fix is not an open wound. It's a choice.
