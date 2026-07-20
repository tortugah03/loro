// Loro's brain. Read it top to bottom — it's one story:
// text goes in → gets split into sentences → each sentence becomes
// audio (synthesized ON THIS DEVICE by Piper-in-WebAssembly) → plays in
// order while the matching sentence lights up.

import * as tts from '@mintplex-labs/piper-tts-web';
import * as pdfjs from 'pdfjs-dist';
// Vite trick: `?url` imports the FILE'S ADDRESS instead of its code —
// pdf.js runs in its own worker thread so big PDFs never freeze the page.
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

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

function loadText(text) {
  stop();                  // never let an old reading loop outlive its text
  sentences = splitSentences(text);
  audioCache = new Array(sentences.length);
  current = -1;

  // One <span> per sentence so we can highlight them individually.
  readerEl.innerHTML = '';
  sentences.forEach((s, i) => {
    const span = document.createElement('span');
    span.textContent = s;
    // Click a sentence to start reading from there — Speechify does this too.
    span.onclick = () => { stop(); unlockAudio(); playFrom(i); };
    readerEl.appendChild(span);
  });

  readerEl.hidden = false;
  $('controls').hidden = false;
}

// ---- 2. making sure the voice + engine exist on this device ----
// We do NOT use the library's tts.download(): it fires its file write without
// awaiting it, so it says "done" while 63 MB are still being flushed to disk —
// and reading the half-written model crashes the engine ("No graph was found
// in the protobuf"). Found 2026-07-20 by our drive test, on fresh profiles
// only. This is the same download, with the await the library forgot.
async function downloadVoice(voiceId, onProgress) {
  const path = tts.PATH_MAP[voiceId];
  for (const url of [`${tts.HF_BASE}/${path}`, `${tts.HF_BASE}/${path}.json`]) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`voice download failed: HTTP ${res.status}`);

    // read the body chunk by chunk so we can show a real progress bar
    const total = Number(res.headers.get('Content-Length')) || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      if (onProgress && url.endsWith('.onnx')) onProgress({ total, loaded });
    }

    // write into OPFS exactly where the library expects to find it
    const dir = await (await navigator.storage.getDirectory())
      .getDirectoryHandle('piper', { create: true });
    const handle = await dir.getFileHandle(url.split('/').pop(), { create: true });
    const writable = await handle.createWritable();
    await writable.write(new Blob(chunks));
    await writable.close();            // ← the await the library forgot
  }
}

// Single-flight: no matter how many buttons get clicked during the first-run
// download, only ONE download/session-setup ever runs (Jester finding #2 —
// two concurrent writers on the same OPFS file would re-create the very
// corruption bug we fixed above). On failure we clear the slot so a retry
// can start clean.
let voiceReady = null;
function ensureVoice() {
  voiceReady ??= (async () => {
    const have = await tts.stored();
    if (!have.includes(VOICE)) {
      statusEl.textContent = 'downloading voice…';
      await downloadVoice(VOICE, (p) => {
        statusEl.textContent =
          `downloading voice… ${Math.round(p.loaded * 100 / p.total)}%`;
      });
    }
    session = await tts.TtsSession.create({ voiceId: VOICE, wasmPaths: WASM_PATHS });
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

      // While this sentence plays, quietly synthesize the NEXT one so the
      // voice never pauses between sentences. (The classic "prefetch" trick.)
      if (i + 1 < sentences.length) synth(i + 1).catch(() => {});

      const url = URL.createObjectURL(wav);
      try {
        player.src = url;
        player.playbackRate = SPEEDS[speedIdx];
        await player.play();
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

function highlight(i) {
  readerEl.querySelectorAll('span').forEach((el, j) =>
    el.classList.toggle('speaking', j === i));
  readerEl.children[i]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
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
  readerEl.querySelectorAll('span').forEach(el => el.classList.remove('speaking'));
}

// ---- 4. reading real files ----
async function extractPdfText(arrayBuffer) {
  const pdf = await pdfjs.getDocument({ data: arrayBuffer }).promise;
  const pages = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    statusEl.textContent = `reading PDF… page ${p} / ${pdf.numPages}`;
    const content = await (await pdf.getPage(p)).getTextContent();
    // A PDF is not text — it's thousands of positioned fragments.
    // getTextContent() hands us the fragments; we stitch them back together.
    pages.push(content.items.map(it => it.str).join(' '));
  }
  return pages.join('\n\n');
}

async function openFile(file) {
  statusEl.classList.remove('error');
  try {
    const text = file.name.toLowerCase().endsWith('.pdf')
      ? await extractPdfText(await file.arrayBuffer())
      : await file.text();              // .txt and .md are already just text
    if (!text.trim()) throw new Error('no readable text found in this file');
    loadText(text);
    statusEl.textContent = `loaded “${file.name}”`;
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
  } catch (err) {
    showError(err);
  } finally {
    $('load-btn').disabled = false;
  }
};

$('file-btn').onclick = () => $('file-input').click();
$('file-input').onchange = (e) => {
  const file = e.target.files[0];
  if (file) openFile(file);
  e.target.value = '';                  // allow re-opening the same file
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
  voiceReady = null;
  session = null;
  try {
    await tts.remove(VOICE);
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
