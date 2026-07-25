// Loro's brain. Read it top to bottom — it's one story:
// text goes in → gets split into sentences → each sentence becomes
// audio (synthesized ON THIS DEVICE by Piper-in-WebAssembly) → plays in
// order while the matching sentence lights up.

import './polyfills.js';   // MUST be first — older iOS Safari lacks Promise.withResolvers
import * as tts from '@mintplex-labs/piper-tts-web';
// pdf.js LEGACY build (transpiled for older browsers). Even so, v6 calls
// Promise.withResolvers, which iPhone Safari < 17.4 doesn't have — so we run
// the worker through our own entry (src/pdf-worker.js) that loads the polyfill
// before pdf.js boots, and give pdf.js that worker as its port.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
// Point pdf.js at OUR worker entry (src/pdf-worker.js) — same as its own worker
// but with the Promise.withResolvers polyfill loaded first, so older iPhone
// Safari doesn't crash. `?worker&url` makes Vite bundle it and hand back a URL.
import pdfWorkerUrl from './pdf-worker.js?worker&url';
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
// fflate: a tiny (~8 KB) unzip library. An .epub is a ZIP of HTML chapters, and
// browsers have no built-in unzip — this fills that one gap. We only decompress
// the text files inside, never the images/fonts, to stay light on phone memory.
import { unzipSync, strFromU8 } from 'fflate';

// The voice Dani picked in the Phase 0 bake-off. ~64 MB, downloaded once,
// then stored in the browser's private file system (OPFS) — offline forever.
const VOICE = 'en_US-lessac-medium';
const SPEEDS = [1, 1.5, 2, 3];

// Lesson from the silence bug: the TTS library quietly loaded its WASM engine
// from a CDN — which 404'd, and would break offline anyway. Now we serve every
// WASM file ourselves from public/wasm/. Offline apps own ALL their parts.
const WASM_PATHS = {
  onnxWasm: `${location.origin}/wasm/`,
  piperData: `${location.origin}/wasm/piper_phonemize.data`,
  piperWasm: `${location.origin}/wasm/piper_phonemize.wasm`,
};
let session = null;  // one TtsSession, created on first use, then reused

// ---- state: everything the app needs to remember between clicks ----
let sentences = [];      // the text, split into sentences
let audioCache = [];     // one synthesis PROMISE per sentence (see synth())
let wordStartsCache = []; // one word-timings PROMISE per sentence (see getWordStarts)
let current = -1;        // index of the sentence being spoken, -1 = none
let playing = false;
let speedIdx = 0;
const player = new Audio();  // the single <audio> element that plays everything

// Jester's audit found that a boolean can't police concurrency: two reading
// loops could both see `playing === true` and fight over the player. So every
// loop takes a ticket number when it starts; any stop/pause/new-play bumps the
// counter, and a loop whose ticket is stale exits quietly at its next check.
let generation = 0;

// ---- grab the page elements once ----
const $ = (id) => document.getElementById(id);
const readerEl = $('reader'), statusEl = $('status');

// Diagnostic readout, shown ONLY when the URL has ?diag=1 — so we can see, on a
// real device we can't run here, whether word timing uses the audio analysis or
// the fallback estimate, plus the frame rate. Invisible in normal use.
const DIAG = new URLSearchParams(location.search).has('diag');
let _lastDecodeErr = '';
let diagEl = null;
if (DIAG) {
  diagEl = document.createElement('div');
  diagEl.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:#000;color:#0f0;font:12px/1.4 monospace;padding:4px 8px;white-space:pre-wrap;';
  addEventListener('DOMContentLoaded', () => document.body.appendChild(diagEl));
}
const setDiag = (t) => { if (diagEl) diagEl.textContent = t; };

// Look-ahead: light each word this many seconds EARLY, to cancel the small lag
// between the audio position and what the ear perceives. Tunable live via
// ?lead=<ms> (e.g. ?lead=200) so it can be dialed in on the real device.
const _leadParam = parseInt(new URLSearchParams(location.search).get('lead'), 10);
const LEAD = (Number.isFinite(_leadParam) ? _leadParam : 150) / 1000;

// ---- 1. loading text into the reader ----
// Intl.Segmenter is the browser's built-in sentence splitter — but Jester
// proved it is NOT abbreviation-aware: it emits "Dr. " as its own sentence.
// So we glue a segment onto the next one when it ends in a known abbreviation.
const ABBREV = /\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|vs|etc|Inc|Ltd|No|Fig|e\.g|i\.e)\.\s*$/i;

function splitSentences(text) {
  const seg = new Intl.Segmenter('en', { granularity: 'sentence' });
  const out = [];
  for (const { segment } of seg.segment(text)) {
    if (out.length && ABBREV.test(out[out.length - 1])) out[out.length - 1] += segment;
    else out.push(segment);
  }
  return out.filter(s => s.trim());
}

// A "block" is one structural chunk of a document — a paragraph, a heading, a
// list item. EVERY source (plain text, markdown, epub) boils down to a list of
// these: { tag, text }. renderBlocks() is the single place that turns that list
// into the reader, so all three formats share one renderer. This is the keystone.
const BLOCK_TAGS = new Set(['h1', 'h2', 'h3', 'p', 'li', 'blockquote']);

function renderBlocks(blocks) {
  stop();                  // never let an old reading loop outlive its text
  sentences = [];          // flat list across all blocks (audio indexes by this)
  readerEl.innerHTML = '';

  let list = null;         // consecutive <li> blocks share one <ul>
  for (const b of blocks) {
    const text = (b.text || '').trim();
    if (!text) continue;
    const tag = BLOCK_TAGS.has(b.tag) ? b.tag : 'p';   // unknown tag → plain paragraph

    if (tag === 'li') {
      if (!list) { list = document.createElement('ul'); readerEl.appendChild(list); }
    } else {
      list = null;         // a non-list block ends the current list
    }

    const el = document.createElement(tag);
    // Split the block into sentences, each a highlightable + clickable span.
    for (const s of splitSentences(text)) {
      const i = sentences.length;          // this sentence's global index
      sentences.push(s);
      const span = document.createElement('span');
      span.className = 'sentence';
      // Wrap each WORD in its own <span.w> (keeping the spaces between them as
      // plain text) so the word-level highlighter can light them one at a time.
      // Splitting with a capturing group keeps the whitespace tokens too.
      for (const tok of s.split(/(\s+)/)) {
        if (!tok) continue;
        if (/\s/.test(tok)) {
          span.appendChild(document.createTextNode(tok));
        } else {
          const w = document.createElement('span');
          w.className = 'w';
          w.textContent = tok;
          span.appendChild(w);
        }
      }
      // Click a sentence to start reading from there — Speechify does this too.
      span.onclick = () => { stop(); unlockAudio(); playFrom(i); };
      el.appendChild(span);
    }
    (list || readerEl).appendChild(el);
  }

  audioCache = new Array(sentences.length);
  wordStartsCache = new Array(sentences.length);
  current = -1;
  readerEl.hidden = false;
  $('controls').hidden = false;
}

// Plain text (.txt, and the text pdf.js hands us from a PDF) has no structure of
// its own, so we infer paragraphs from blank lines and un-wrap soft line breaks.
function textToBlocks(text) {
  return text
    .split(/\n\s*\n+/)                              // blank line = paragraph break
    .map(p => p.replace(/\s*\n\s*/g, ' ').trim())   // un-wrap lines within a paragraph
    .filter(Boolean)
    .map(t => ({ tag: 'p', text: t }));
}

function loadText(text) {
  renderBlocks(textToBlocks(text));
}

// ---- 1b. structured formats → blocks ----
// The SHARED walker. An .epub chapter is XHTML; markdown compiles to HTML. Both
// become a DOM, and this turns a DOM into our block list. It keeps only the
// blocks we read (headings, paragraphs, list items, quotes) and takes their
// clean text — scripts, styles and unknown wrappers are simply walked past.
const HTML_BLOCK_MAP = {
  H1: 'h1', H2: 'h2', H3: 'h3', H4: 'h3', H5: 'h3', H6: 'h3',
  P: 'p', LI: 'li', BLOCKQUOTE: 'blockquote',
};
const HTML_BLOCK_SELECTOR = 'h1,h2,h3,h4,h5,h6,p,li,blockquote';

function domToBlocks(root) {
  const blocks = [];
  (function walk(node) {
    for (const el of node.children) {
      const tag = HTML_BLOCK_MAP[el.tagName.toUpperCase()];
      // A block with no block-level descendants is a "leaf" — take its text.
      // A block that CONTAINS sub-blocks (blockquote>p, li>ul) or a plain
      // container (div/section) we recurse into, to reach the real leaves.
      if (tag && !el.querySelector(HTML_BLOCK_SELECTOR)) {
        const text = el.textContent.replace(/\s+/g, ' ').trim();
        if (text) blocks.push({ tag, text });
      } else {
        walk(el);
      }
    }
  })(root);
  return blocks;
}

function htmlToBlocks(html) {
  // DOMParser never runs scripts, and domToBlocks only reads textContent — so
  // even a hostile file can't execute anything. Safe by construction.
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return domToBlocks(doc.body);
}

// A tiny, safe Markdown → HTML compiler. We escape HTML first (so a literal
// "<b>" in the file shows as text, never as a tag), then translate the markdown
// we care about. Inline marks become <strong>/<em>/… — domToBlocks later flattens
// them to clean words, so Piper reads "bold", not "star star bold".
function escapeHtml(s) {
  return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
function inlineMd(escaped) {
  return escaped
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')             // image → its alt text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '<a>$1</a>')       // link → just the text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}
function markdownToHtml(md) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let para = [], inList = false, inCode = false;
  const flushPara = () => { if (para.length) { html.push(`<p>${inlineMd(para.join(' '))}</p>`); para = []; } };
  const closeList = () => { if (inList) { html.push('</ul>'); inList = false; } };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {                 // ``` fence: flip code mode
      if (inCode) inCode = false; else { flushPara(); closeList(); inCode = true; }
      continue;
    }
    if (inCode) { para.push(escapeHtml(line)); continue; }

    const t = line.trim();
    if (!t) { flushPara(); closeList(); continue; }        // blank line = break

    let m;
    if ((m = t.match(/^(#{1,6})\s+(.*)$/))) {              // # heading
      flushPara(); closeList();
      const level = Math.min(m[1].length, 3);
      html.push(`<h${level}>${inlineMd(escapeHtml(m[2]))}</h${level}>`);
    } else if ((m = t.match(/^>\s?(.*)$/))) {              // > quote
      flushPara(); closeList();
      html.push(`<blockquote>${inlineMd(escapeHtml(m[1]))}</blockquote>`);
    } else if ((m = t.match(/^(?:[-*+]|\d+\.)\s+(.*)$/))) { // - / 1. list item
      flushPara();
      if (!inList) { html.push('<ul>'); inList = true; }
      html.push(`<li>${inlineMd(escapeHtml(m[1]))}</li>`);
    } else {                                                // plain line of a paragraph
      closeList();
      para.push(escapeHtml(t));
    }
  }
  flushPara(); closeList();
  return html.join('\n');
}

// ---- 1c. EPUB → blocks ----
// An .epub is a ZIP with a trail of breadcrumbs:
//   META-INF/container.xml  →  names the .opf "package" file
//   the .opf                →  <manifest> (id → file) + <spine> (the reading ORDER)
//   each spine item         →  an XHTML chapter (which domToBlocks already reads)
// We follow that trail, stitch the chapters in spine order, and hand back blocks.

// XML helper: find elements by their local name, ignoring any namespace prefix
// (.opf files sometimes use <opf:item>, sometimes <item> — this handles both).
const byLocal = (root, name) =>
  [...root.getElementsByTagName('*')].filter(e => e.localName?.toLowerCase() === name);

// Join a chapter href onto the .opf's folder and normalise ".." / "." segments,
// so "OEBPS/" + "../text/ch1.xhtml" resolves to the real ZIP entry name.
function resolveZipPath(baseDir, href) {
  const parts = (baseDir + decodeURIComponent(href.split('#')[0])).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

function extractEpub(arrayBuffer) {
  // Decompress only the text entries (xhtml/html/xml/opf/ncx) — skip images and
  // fonts so a picture-heavy book doesn't blow up memory on the phone.
  const files = unzipSync(new Uint8Array(arrayBuffer), {
    filter: (f) => /\.(x?html?|xml|opf|ncx)$/i.test(f.name),
  });
  const read = (path) => (files[path] ? strFromU8(files[path]) : null);
  const parseXml = (s) => new DOMParser().parseFromString(s, 'application/xml');

  const containerXml = read('META-INF/container.xml');
  if (!containerXml) throw new Error('not a valid EPUB (no container.xml)');
  const opfPath = byLocal(parseXml(containerXml), 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath || !read(opfPath)) throw new Error('EPUB has no readable package file');

  const opf = parseXml(read(opfPath));
  const manifest = {};                       // id → href
  for (const item of byLocal(opf, 'item')) manifest[item.getAttribute('id')] = item.getAttribute('href');
  const opfDir = opfPath.replace(/[^/]*$/, '');   // folder the .opf lives in

  const blocks = [];
  for (const ref of byLocal(opf, 'itemref')) {    // <spine> = reading order
    const href = manifest[ref.getAttribute('idref')];
    if (!href) continue;
    const chapter = read(resolveZipPath(opfDir, href));
    if (!chapter) continue;
    // Parse chapters as HTML (lenient) and reuse the same walker as markdown.
    const doc = new DOMParser().parseFromString(chapter, 'text/html');
    blocks.push(...domToBlocks(doc.body));
  }
  if (!blocks.length) throw new Error('no readable text found in this EPUB');
  return blocks;
}

// ---- 2. making sure the voice + engine exist on this device ----
// The model is ~63 MB. Two ways it goes wrong across browsers, both fixed here:
//   • the library's tts.download() doesn't await its OPFS write (half-written
//     model → "No graph in protobuf"); and its main-thread createWritable() is
//     flaky on iOS Safari specifically.
//   • so we download in a Web Worker using createSyncAccessHandle() — the OPFS
//     write API Safari has supported reliably since 2021 — and VERIFY the byte
//     count. See src/voice-worker.js.
const MODEL_MIN_BYTES = 60_000_000;    // real model ≈ 63.2 MB; anything smaller is corrupt

function voiceFileName() {
  return tts.PATH_MAP[VOICE].split('/').pop();          // e.g. en_US-lessac-medium.onnx
}

// Is a COMPLETE, usable model already on this device? (Not just "a file exists"
// — that was the bug: a truncated file exists, so we skipped re-downloading it
// and then crashed forever. Now we check the size.)
async function voiceHealthy() {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('piper');
    const size = (await (await dir.getFileHandle(voiceFileName())).getFile()).size;
    return size >= MODEL_MIN_BYTES;
  } catch { return false; }
}

// Silently delete the stored voice (ignores "not there" — unlike tts.remove(),
// which logs a NotFoundError to the console on a fresh device).
async function wipeVoice() {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('piper');
    for (const n of [voiceFileName(), `${voiceFileName()}.json`]) {
      await dir.removeEntry(n).catch(() => {});
    }
  } catch { /* no piper/ dir yet — nothing to wipe */ }
}

function downloadVoiceInWorker(onProgress) {
  const path = tts.PATH_MAP[VOICE];
  const files = [
    { url: `${tts.HF_BASE}/${path}`, name: voiceFileName(), onnx: true },
    { url: `${tts.HF_BASE}/${path}.json`, name: `${voiceFileName()}.json`, onnx: false },
  ];
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./voice-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onProgress?.(m);
      else if (m.type === 'done') { worker.terminate(); resolve(); }
      else if (m.type === 'error') { worker.terminate(); reject(new Error(m.message)); }
    };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || 'voice worker failed')); };
    worker.postMessage({ files });
  });
}

// Single-flight: no matter how many buttons get clicked during the first-run
// download, only ONE download/session-setup ever runs (Jester finding #2 —
// two concurrent writers on the same OPFS file would corrupt it). On failure
// we clear the slot so a retry can start clean.
let voiceReady = null;
function ensureVoice() {
  voiceReady ??= (async () => {
    if (!(await voiceHealthy())) {
      statusEl.textContent = 'downloading voice…';
      await downloadVoiceInWorker((p) => {      // worker truncates the file, so no pre-wipe needed
        statusEl.textContent = p.total
          ? `downloading voice… ${Math.round(p.loaded * 100 / p.total)}%`
          : `downloading voice… ${(p.loaded / 1e6).toFixed(0)} MB`;
      });
      if (!(await voiceHealthy())) throw new Error('voice download incomplete — tap 🔁 to retry');
    }
    // If the model is on disk but somehow still unreadable, wipe once and retry.
    try {
      session = await tts.TtsSession.create({ voiceId: VOICE, wasmPaths: WASM_PATHS });
    } catch (err) {
      await wipeVoice();
      throw new Error(`voice unreadable (${err.message}) — tap 🔁 to re-download`);
    }
  })().catch((err) => { voiceReady = null; throw err; });
  return voiceReady;
}

// Synthesize sentence i. We cache the PROMISE, not the result — so if the
// reading loop asks for a sentence the prefetch already started, it joins
// that work instead of launching a duplicate synthesis (Jester finding #7).
function synth(i) {
  audioCache[i] ??= session.predict(sentences[i])
    .catch((err) => { audioCache[i] = null; throw err; });
  return audioCache[i];
}

// When something breaks, SAY SO. The silence bug hid for a whole session
// because errors died invisibly in the console.
function showError(err) {
  statusEl.textContent = `⚠ ${err.message || err}`;
  statusEl.classList.add('error');
  console.error(err);
}

// Nothing fails silently: surface anything that escapes a try/catch — including
// errors thrown out of the pdf.js worker — in the status bar.
addEventListener('error', (e) => showError(e.error || new Error(e.message)));
addEventListener('unhandledrejection', (e) => showError(e.reason || new Error('unhandled rejection')));

// ---- 3. the reading loop ----
async function playFrom(start) {
  const gen = ++generation;            // take a ticket: I'm the only valid loop now
  playing = true;
  $('play-btn').textContent = '⏸ Pause';
  statusEl.classList.remove('error');

  try {
    await ensureVoice();
    for (let i = start; i < sentences.length; i++) {
      if (generation !== gen) return;  // a newer loop (or stop) replaced me
      current = i;
      highlight(i);
      statusEl.textContent = `sentence ${i + 1} / ${sentences.length}`;

      const wav = await synth(i);
      if (generation !== gen) return;

      // While this sentence plays, quietly synthesize the NEXT one AND analyze its
      // audio for word timings — so both are ready with no pause or catch-up lag.
      if (i + 1 < sentences.length) synth(i + 1).then(w => getWordStarts(i + 1, w)).catch(() => {});

      // Make sure THIS sentence's word timings are ready before audio starts, so
      // the highlight locks on from the first word (cache hit = instant).
      const starts = await getWordStarts(i, wav);
      if (generation !== gen) return;

      const url = URL.createObjectURL(wav);
      try {
        player.src = url;
        player.playbackRate = SPEEDS[speedIdx];
        await player.play();
        startWordHighlight(readerEl.querySelectorAll('.sentence')[i], starts, gen);
        await new Promise(res => { player.onended = res; player.onpause = res; });
      } finally {
        URL.revokeObjectURL(url);      // tidy up even if play() throws
      }
    }
  } catch (err) {
    if (generation === gen) showError(err);
    return;
  }

  if (generation === gen) {            // reached the end naturally:
    current = -1;                      // …so the next Play starts from the top
    stop();
  }
}

// Phones (iPhone especially) only allow sound that starts INSIDE a user's
// tap. Synthesis takes longer than that grace period — so on the very first
// tap we play a tiny silent WAV immediately, which "blesses" our player
// element for all future programmatic plays. Classic mobile-audio unlock.
let unlocked = false;
function unlockAudio() {
  if (unlocked) return;
  unlocked = true;
  // Wake the decode engine inside the user's tap — iOS keeps a freshly-made
  // AudioContext suspended, which can make the first clip's analysis cold.
  try { getAudioCtx().resume?.(); } catch {}
  // 44-byte WAV header + 4 bytes of silence, built right here in JS.
  const h = new DataView(new ArrayBuffer(48));
  const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 40, true); w(8, 'WAVEfmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, 22050, true); h.setUint32(28, 44100, true);
  h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, 'data'); h.setUint32(40, 4, true);
  const url = URL.createObjectURL(new Blob([h.buffer], { type: 'audio/wav' }));
  player.src = url;
  player.play().catch(() => {}).finally(() => URL.revokeObjectURL(url));
}

// ---- Part D: word-level timing (estimated) ----
// Piper hands us a finished audio clip per sentence — with NO per-word
// timestamps. So we ESTIMATE: split the sentence into words and share the clip's
// duration among them, weighted by how long each word takes to say. A cheap,
// surprisingly good weight is the syllable count (≈ groups of vowels). Not
// perfect, but for reading it feels right — and it needs nothing Piper won't give.
function syllables(word) {
  const m = word.toLowerCase().match(/[aeiouy]+/g);
  return m ? m.length : 1;               // every word is at least one beat
}

// A word takes LONGER when Piper pauses after it: a short beat at a mid-sentence
// break (comma, dash…), a longer one at the end of a clause (. ! ?). We fold that
// pause into the word's weight so its highlight lingers over the pause instead of
// the next word lighting up early. (Exercise 10 — judge the result by ear.)
function wordWeight(word) {
  let w = syllables(word);
  if (/[,;:—–]$/.test(word)) w += 1;     // mid-sentence pause
  if (/[.!?…]$/.test(word)) w += 1;      // end-of-clause pause
  return w;
}
function estimateWordTimings(words, duration) {
  const weights = words.map(wordWeight);
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let t = 0;
  return weights.map((w) => {
    const start = t;
    t += (w / total) * duration;         // this word's share of the clip
    return { start, end: t };
  });
}

// One reusable AudioContext, only for DECODING clips (never plays through it —
// the <audio> element does the sound). Created lazily; decoding works even while
// the context is suspended, so no user-gesture dance is needed.
let audioCtx = null;
const getAudioCtx = () => (audioCtx ??= new (window.AudioContext || window.webkitAudioContext)());

// The accurate word timings: LOOK AT THE AUDIO. Measured on real Piper clips,
// ~20% of a clip is silence — leading padding plus the pauses Piper takes at
// commas/periods. We find where speech actually is, then place words onto the
// speech only, so the highlight holds still during a pause instead of drifting.
// Returns an array of word START times (seconds), or null if analysis fails
// (caller falls back to the text-only estimate).
async function speechWordStarts(wavBlob, words) {
  try {
    const audio = await getAudioCtx().decodeAudioData((await wavBlob.arrayBuffer()).slice(0));
    const sr = audio.sampleRate, data = audio.getChannelData(0);
    const W = Math.max(1, Math.floor(sr * 0.02));     // 20 ms analysis window
    const winS = W / sr;

    // amplitude envelope (RMS per window)
    const env = [];
    for (let i = 0; i < data.length; i += W) {
      let s = 0, n = 0;
      for (let j = i; j < i + W && j < data.length; j++) { s += data[j] * data[j]; n++; }
      env.push(Math.sqrt(s / n));
    }
    let peak = 0; for (const e of env) if (e > peak) peak = e;
    if (peak <= 0) return null;
    const thr = peak * 0.10;                           // 10% of peak ≈ "is this speech?"

    // Group "loud" windows into speech segments. Tuned on real Piper clips: a
    // more sensitive threshold (10%) catches shallow real pauses, but we still
    // BRIDGE gaps < 100 ms — measurement showed those are stop-consonants inside
    // words (the hard "p" in parrot), not pauses, and splitting on them adds
    // jitter. Blips < 40 ms are dropped as noise. Net: real pauses ≥ ~100 ms
    // survive as anchors; fake ones don't.
    const MERGE_WIN = 5;    // 100 ms — shorter gaps are bridged (same word)
    const MIN_SEG_WIN = 2;  // 40 ms — shorter "speech" is noise, discarded
    const segs = [];
    for (let i = 0; i < env.length; i++) {
      if (env[i] > thr) {
        const last = segs[segs.length - 1];
        if (last && i - last.endWin < MERGE_WIN) last.endWin = i + 1;
        else segs.push({ startWin: i, endWin: i + 1 });
      }
    }
    const kept = segs.filter(s => s.endWin - s.startWin >= MIN_SEG_WIN);
    if (!kept.length) return null;
    const speech = kept.map(s => ({ start: s.startWin * winS, end: s.endWin * winS }));
    const speechTotal = speech.reduce((a, s) => a + (s.end - s.start), 0) || 1;

    // map a position in "speech-time" (silence removed) back to REAL clip time
    const toReal = (x) => {
      let acc = 0;
      for (const s of speech) {
        const len = s.end - s.start;
        if (x <= acc + len) return s.start + (x - acc);
        acc += len;
      }
      return speech[speech.length - 1].end;
    };

    // spread words across the speech by weight; each word's start is real time
    const weights = words.map(wordWeight);
    const wTotal = weights.reduce((a, b) => a + b, 0) || 1;
    let cum = 0;
    const starts = weights.map((w) => {
      const start = toReal((cum / wTotal) * speechTotal);
      cum += w;
      return start;
    });
    starts.segs = speech.length;                        // diagnostic: how many speech runs
    return starts;
  } catch (e) {
    _lastDecodeErr = (e && e.message) || String(e);     // diagnostic: WHY audio failed on this device
    return null;                                        // decode unsupported → fall back to estimate
  }
}

// Compute (once, cached) the word-start times for sentence i from its clip.
// Called during prefetch so the timings are READY before the clip plays — that's
// what removes the "catch-up" lag at the start of a sentence. Returns a promise
// resolving to an array of starts, or null (→ caller uses the text estimate).
function getWordStarts(i, wav) {
  wordStartsCache[i] ??= (async () => {
    const sentEl = readerEl.querySelectorAll('.sentence')[i];
    const words = sentEl ? [...sentEl.querySelectorAll('.w')].map(el => el.textContent) : [];
    return words.length ? await speechWordStarts(wav, words) : null;
  })().catch(() => null);
  return wordStartsCache[i];
}

// Warm the FIRST sentence as soon as the voice is ready — synthesize it and
// analyze its timing now — so the very first Play is a cache hit, as smooth as a
// resume. The first sentence is the ONLY one nothing runs before, so without
// this it alone cold-starts (it lagged; a pause+play "fixed" it by warming).
function prewarmFirst() {
  if (session && sentences.length) synth(0).then(w => getWordStarts(0, w)).catch(() => {});
}

function highlight(i) {
  // Sentences now live INSIDE paragraph blocks, so we can't index children
  // directly — we grab every .sentence span in document order (which matches
  // the flat `sentences` array) and light up number i.
  const spans = readerEl.querySelectorAll('.sentence');
  spans.forEach((el, j) => el.classList.toggle('speaking', j === i));
  spans[i]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// The word-level highlighter. Once a sentence's clip is playing we know its
// duration, so we estimate each word's slice and — ~60×/sec via
// requestAnimationFrame — light up the word that `player.currentTime` sits in.
// It stops itself when the clip ends/pauses, or when a newer loop takes the
// ticket (generation): the same one mechanism that governs every other loop.
function startWordHighlight(sentenceEl, starts, gen) {
  if (!sentenceEl) return;
  // clear any word left lit from a previous clip / a pause-then-resume
  readerEl.querySelectorAll('.word-speaking').forEach(el => el.classList.remove('word-speaking'));

  const wordEls = [...sentenceEl.querySelectorAll('.w')];
  if (!wordEls.length) return;

  // `starts` is the audio-derived array, already resolved (computed at prefetch).
  // If it's null (audio analysis failed), fall back to the text estimate once the
  // clip's duration is known — so a word always lights up.
  let resolved = starts, wi = -1, lastFrame = performance.now();
  let posBase = null, wallBase = 0;              // our own playback clock (see below)

  const tick = () => {
    if (generation !== gen) return;              // a newer loop replaced me — stop() will clear
    if (!resolved && isFinite(player.duration) && player.duration > 0) {
      resolved = estimateWordTimings(wordEls.map(el => el.textContent), player.duration).map(t => t.start);
    }
    if (resolved) {
      // iOS cold-start bug: on the FIRST clip, player.currentTime can freeze at 0
      // while the audio really plays, then jump to the end — which stuck the
      // highlight on word 1, then leapt it to the last word. So we run a wall-clock
      // timer (advancing at playbackRate) and only re-sync to currentTime when it
      // AGREES with us — i.e. when it's actually ticking. Smooth through the freeze,
      // exact once currentTime is healthy.
      const ct = player.currentTime, rate = player.playbackRate || 1, nowMs = performance.now();
      if (posBase === null) { posBase = ct; wallBase = nowMs; }
      let pos = posBase + (nowMs - wallBase) / 1000 * rate;
      if (ct > 0 && Math.abs(ct - pos) < 0.4) { posBase = ct; wallBase = nowMs; pos = ct; }

      const t = pos + LEAD;                        // look ahead to cancel the lag
      let idx = Math.max(wi, 0);
      while (idx + 1 < resolved.length && t >= resolved[idx + 1]) idx++;
      if (idx !== wi) {
        if (wi >= 0) wordEls[wi].classList.remove('word-speaking');
        wordEls[idx].classList.add('word-speaking');
        wi = idx;
      }
      if (DIAG) {
        const now = performance.now(), fps = 1000 / (now - lastFrame); lastFrame = now;
        setDiag(`pos=${pos.toFixed(2)} ct=${ct.toFixed(2)} dur=${(player.duration || 0).toFixed(2)}  word ${idx + 1}/${resolved.length}  fps=${fps.toFixed(0)}  lead=${(LEAD * 1000).toFixed(0)}ms\n`
          + `src=${starts ? 'AUDIO segs=' + starts.segs : 'ESTIMATE' + (_lastDecodeErr ? ' — decode failed: ' + _lastDecodeErr : '')}`);
      }
    }
    if (!player.paused && !player.ended) requestAnimationFrame(tick);
    else if (wi >= 0) wordEls[wi].classList.remove('word-speaking');   // clean up at clip end
  };
  requestAnimationFrame(tick);
}

// Pause keeps `current` (resume restarts the sentence — by design);
// stop() also clears the highlight. Both bump the generation so any
// running loop finds its ticket stale and exits.
function pause() {
  generation++;
  playing = false;
  player.pause();
  $('play-btn').textContent = '▶ Play';
}

function stop() {
  pause();
  readerEl.querySelectorAll('.speaking, .word-speaking')
    .forEach(el => el.classList.remove('speaking', 'word-speaking'));
}

// ---- 4. reading real files ----
async function extractPdfText(arrayBuffer) {
  const loadingTask = pdfjs.getDocument({ data: arrayBuffer });
  try {
    const pdf = await loadingTask.promise;
    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      statusEl.textContent = `reading PDF… page ${p} / ${pdf.numPages}`;
      const content = await (await pdf.getPage(p)).getTextContent();
      // A PDF is not text — it's thousands of positioned fragments.
      // getTextContent() hands us the fragments; we stitch them back together.
      // Some items are layout markers without `.str`, so guard it.
      pages.push(content.items.map(it => it.str ?? '').join(' '));
    }
    return pages.join('\n\n');
  } finally {
    await loadingTask.destroy();   // pdf.js manages its own worker lifecycle
  }
}

async function openFile(file) {
  statusEl.classList.remove('error');
  const name = file.name.toLowerCase();
  try {
    // Each format's only job is to produce a block list; renderBlocks does the
    // rest. Adding .epub later is just one more branch here.
    let blocks;
    if (name.endsWith('.pdf')) {
      blocks = textToBlocks(await extractPdfText(await file.arrayBuffer()));
    } else if (name.endsWith('.epub')) {
      blocks = extractEpub(await file.arrayBuffer());
    } else if (name.endsWith('.md') || name.endsWith('.markdown')) {
      blocks = htmlToBlocks(markdownToHtml(await file.text()));
    } else {                            // .txt and anything else: treat as plain text
      blocks = textToBlocks(await file.text());
    }
    if (!blocks.length) throw new Error('no readable text found in this file');
    renderBlocks(blocks);
    statusEl.textContent = `loaded “${file.name}”`;
    prewarmFirst();                 // warm the first sentence if the voice is ready
  } catch (err) {
    showError(err);
  }
}

// ---- 5. wiring the buttons ----
$('load-btn').onclick = async () => {
  const text = $('text-input').value.trim();
  if (!text) return;
  loadText(text);
  $('load-btn').disabled = true;
  try {
    await ensureVoice();
    statusEl.textContent = 'voice ready';
    prewarmFirst();                 // make the first Play a warm cache hit
  } catch (err) {
    showError(err);
  } finally {
    $('load-btn').disabled = false;
  }
};

// No JS trigger needed: the <label for="file-input"> opens the picker natively
// (the only pattern iOS Safari reliably honors). We just react to the choice.
$('file-input').onchange = async (e) => {
  const file = e.target.files[0];
  if (file) await openFile(file);       // finish reading before we touch the input
  e.target.value = '';                  // then clear it, so the same file can be re-picked
};

$('play-btn').onclick = () => {
  if (playing) pause();
  else { unlockAudio(); playFrom(current < 0 ? 0 : current); }
};

$('stop-btn').onclick = () => { stop(); current = -1; };

$('speed-btn').onclick = () => {
  speedIdx = (speedIdx + 1) % SPEEDS.length;
  $('speed-btn').textContent = `${SPEEDS[speedIdx]}×`;
  player.playbackRate = SPEEDS[speedIdx];  // takes effect mid-sentence, instantly
};

// Recovery hatch: phones can evict browser storage when space runs out.
// If the voice ever goes bad, this wipes and re-downloads it cleanly.
$('voice-btn').onclick = async () => {
  stop();
  current = -1;
  audioCache = new Array(sentences.length);
  wordStartsCache = new Array(sentences.length);
  voiceReady = null;
  session = null;
  try {
    await wipeVoice();
    await ensureVoice();
    statusEl.textContent = 'voice ready';
  } catch (err) {
    showError(err);
  }
};

// ---- 6. the service worker: Loro's offline doorman ----
// Registered only for the built app (`import.meta.env.PROD`) so the dev
// server never fights the cache. See public/sw.js — it's short and honest.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('/sw.js');
}
