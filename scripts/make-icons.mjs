// Generate Loro's app icons: render the parrot emoji on the brand background
// in headless Chromium and screenshot it at each required size.
// Run: node scripts/make-icons.mjs
import { mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer-core';

const SIZES = [
  { px: 512, file: 'loro-512.png' },   // Android/manifest large + maskable
  { px: 192, file: 'loro-192.png' },   // manifest small
  { px: 180, file: 'apple-touch-icon.png' }, // what iOS actually uses
];

mkdirSync(new URL('../public/icons', import.meta.url), { recursive: true });
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/chromium',
  headless: 'new',
  args: ['--no-sandbox'],
});
const page = await browser.newPage();

for (const { px, file } of SIZES) {
  await page.setViewport({ width: px, height: px });
  // emoji at ~62% of the tile, centered — safe inside maskable-icon zones
  await page.setContent(`<body style="margin:0;width:${px}px;height:${px}px;
    display:grid;place-items:center;background:#e07a3f;
    font-size:${Math.round(px * 0.62)}px">🦜</body>`);
  await page.screenshot({
    path: new URL(`../public/icons/${file}`, import.meta.url).pathname,
  });
  console.log(`icons/${file} (${px}×${px})`);
}
await browser.close();
