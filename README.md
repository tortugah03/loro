# Loro 🦜

Offline read-aloud with synchronized highlighting — Loro follows along sentence
by sentence and **word by word** as it speaks. Load a file (EPUB, PDF, Markdown,
or plain text) or paste text, and Loro reads it to you with the voice running
**entirely on your device** — no cloud, no account, no subscription. Books,
articles and notes render as clean formatted documents, and your files never
leave the machine.

The engine is
[Piper](https://github.com/rhasspy/piper) compiled to WebAssembly
(via [@mintplex-labs/piper-tts-web](https://github.com/Mintplex-Labs/piper-tts-web));
the voice is `en_US-lessac-medium`. Installable as a PWA — works in airplane mode.

## Develop

```bash
npm install
npm run dev          # live-reloading dev server (no service worker)
npm run build        # produce dist/ — the whole shippable app
npm run preview      # serve the built app locally
npm run test:drive   # headless end-to-end test incl. an offline litmus
```

## Deploy

See [DEPLOY.md](./DEPLOY.md). Short version: `dist/` is static files — host it
anywhere with HTTPS. Cloudflare Pages is the paved path.
Even Shorter version Tell your Claude Code to build it:
```
Claude build and setup the following repo https://github.com/tortugah03/loro.git
```

## The story of how it was built

`LESSONS.md` — one lesson per milestone, written for a learner. Start there.
