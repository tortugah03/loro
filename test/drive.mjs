// Loro's first automated test: drive the real app in a headless browser,
// exactly like a user — paste, Load, Play — and fail loudly on any console
// error, page crash, or failed network request. This script found the
// 2026-07-20 silence bug (a TTS engine secretly loading from a dead CDN).
//
// Run with: npm run test:drive   (starts its own preview server, cleans up after)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const PORT = 4199;                    // own port — never collides with `npm run dev`
const problems = [];
let offline = false;                  // while true, failed network requests are EXPECTED

// 1. start a fresh preview server for the built app
const server = spawn('npx', ['vite', 'preview', '--port', String(PORT)],
  { cwd: new URL('..', import.meta.url).pathname, stdio: 'ignore' });
for (let i = 0; i < 30; i++) {
  try { await fetch(`http://localhost:${PORT}`); break; }
  catch { await new Promise(r => setTimeout(r, 1000)); }
}

// 2. drive the app
const profile = mkdtempSync(join(tmpdir(), 'loro-test-'));
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/chromium',
  headless: 'new',
  args: ['--no-sandbox', '--mute-audio', `--user-data-dir=${profile}`],
});
try {
  const page = await browser.newPage();
  page.on('console', m => { if (m.type() === 'error') problems.push(`console.error: ${m.text()}`); });
  page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
  // Offline, the service worker's network-first navigation attempt is SUPPOSED
  // to fail before falling back to cache — so only flag network failures while
  // we believe we're online.
  page.on('requestfailed', r => {
    if (!offline) problems.push(`request failed: ${r.url().slice(0, 100)}`);
  });

  await page.goto(`http://localhost:${PORT}`, { waitUntil: 'networkidle2' });

  // ---- file loading (regression: this shipped broken on iOS once) ----
  // Load each supported type and confirm the reader actually populates.
  const fixtures = new URL('./fixtures/', import.meta.url).pathname;
  for (const [file, minSpans] of [['sample.txt', 2], ['sample.md', 2], ['sample.pdf', 1], ['sample.epub', 2]]) {
    const input = await page.$('#file-input');
    await input.uploadFile(fixtures + file);
    await page.evaluate(() => document.getElementById('file-input')
      .dispatchEvent(new Event('change', { bubbles: true })));
    try {
      await page.waitForFunction((f) =>
        document.getElementById('status').textContent.includes(`loaded “${f}”`),
        { timeout: 15000 }, file);
    } catch { problems.push(`file load: ${file} never reached "loaded" status`); }
    const spans = await page.evaluate(() => document.querySelectorAll('#reader .sentence').length);
    if (spans < minSpans) problems.push(`file load: ${file} produced ${spans} sentences (< ${minSpans})`);

    // Markdown must render as structure, not read its own syntax aloud:
    // the reader text should carry no raw "**" or leading "# ", and the
    // heading/list should have produced real <h1>/<ul> elements.
    if (file === 'sample.md') {
      const md = await page.evaluate(() => ({
        text: document.getElementById('reader').textContent,
        structure: !!document.querySelector('#reader h1') && !!document.querySelector('#reader ul li'),
      }));
      if (/\*\*|(^|\s)#\s/.test(md.text)) problems.push('markdown: raw syntax leaked into the reader');
      if (!md.structure) problems.push('markdown: heading/list did not render as <h1>/<ul>');
    }

    // EPUB must unzip, follow the spine, and render the chapter with its heading.
    if (file === 'sample.epub') {
      const ok = await page.evaluate(() => {
        const h1 = document.querySelector('#reader h1');
        return !!h1 && h1.textContent.includes('Chapter One')
          && document.getElementById('reader').textContent.includes('read aloud');
      });
      if (!ok) problems.push('epub: chapter heading/body did not render');
    }
  }

  await page.type('#text-input', 'Hello Dani. This is the first sentence. Here is the second one.');
  await page.click('#load-btn');
  await page.waitForFunction(
    () => document.getElementById('status').textContent.includes('voice ready'),
    { timeout: 240000 });                      // first run downloads the ~64 MB voice

  await page.click('#play-btn');
  await page.waitForFunction(
    () => document.getElementById('status').textContent.startsWith('sentence'),
    { timeout: 60000 });

  // Part D: as the clip plays, a word should light up (.w.word-speaking)
  try {
    await page.waitForFunction(
      () => document.querySelector('#reader .w.word-speaking') !== null,
      { timeout: 15000 });
  } catch { problems.push('word highlight: no .w.word-speaking appeared during playback'); }

  // as soon as playback continues, click the LAST sentence — the gesture that
  // used to spawn a second reading loop racing the first (Jester finding #1)
  await page.evaluate(() => document.querySelectorAll('#reader .sentence')[2].click());

  // success = the reader jumps to sentence 3, finishes it, and the button
  // resets — exactly one loop surviving, no console errors along the way
  await page.waitForFunction(
    () => document.getElementById('status').textContent.includes('sentence 3 / 3')
       && document.getElementById('play-btn').textContent.includes('Play'),
    { timeout: 60000 });

  // ---- the airplane-mode litmus (Milestone 3) ----
  // By now the service worker is registered and — because we just read aloud —
  // the WASM engine chunks have flowed through it into the cache. The voice is
  // in OPFS. So Loro should survive a full network blackout.
  await page.waitForFunction(
    () => navigator.serviceWorker.controller !== null, { timeout: 15000 });

  offline = true;
  await page.setOfflineMode(true);           // ✈️ cut every network request
  await page.reload({ waitUntil: 'domcontentloaded' });

  // the reqfail listener would already have flagged any asset that tried the
  // network and failed; now prove the app still WORKS end to end while offline
  await page.type('#text-input', 'Offline test. The parrot still speaks.');
  await page.click('#load-btn');
  await page.click('#play-btn');
  await page.waitForFunction(
    () => document.getElementById('status').textContent.includes('sentence 2 / 2')
       && document.getElementById('play-btn').textContent.includes('Play'),
    { timeout: 60000 });
  await page.setOfflineMode(false);
  offline = false;
} catch (err) {
  problems.push(`drive failed: ${err.message}`);
} finally {
  await browser.close();
  server.kill();
  rmSync(profile, { recursive: true, force: true });
}

if (problems.length) {
  console.error('❌ Loro drive test FAILED:');
  problems.forEach(p => console.error('  - ' + p));
  process.exit(1);
}
console.log('✅ Loro drive test passed: loaded, synthesized, played to the end, console clean.');
