// End-to-end: real CLI process, real HTTP server, system Chrome (headless).
// Run with `pnpm e2e`. Needs Google Chrome installed; Playwright browsers are
// not downloaded (playwright-core + channel: 'chrome').
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { makeDemo } from '../scripts/make-demo.mjs';

const ROWS = 1_000_000;
const BIN = new URL('../dist/bin.js', import.meta.url).pathname;

/** @type {string} */
let dir;
/** @type {{ oldPath: string, newPath: string }} */
let files;
/** @type {import('playwright-core').Browser} */
let browser;

/**
 * Starts the CLI and resolves with the printed URL.
 * @param {string[]} args
 * @returns {Promise<{ url: string, stop: () => Promise<void> }>}
 */
function startCli(args) {
  const child = spawn(process.execPath, [BIN, ...args, '--no-open'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      const m = /http:\/\/127\.0\.0\.1:\d+\/#t=\S+/.exec(String(chunk));
      if (m)
        resolve({
          url: m[0],
          stop: () =>
            new Promise((done) => {
              child.once('exit', () => done());
              child.kill('SIGINT');
            }),
        });
    });
    child.once('exit', (code) => reject(new Error(`cli exited ${code}: ${stderr}`)));
  });
}

/**
 * Pixel statistics of the grid canvas: distinct colors and luminance spread.
 * @param {import('playwright-core').Page} page
 */
async function canvasStats(page) {
  return page.evaluate(() => {
    const c = /** @type {HTMLCanvasElement} */ (document.querySelector('canvas.grid-canvas'));
    const ctx = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
    const { data } = ctx.getImageData(0, 0, c.width, c.height);
    const colors = new Set();
    let sum = 0;
    let sumSq = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const r = /** @type {number} */ (data[i]);
      const g = /** @type {number} */ (data[i + 1]);
      const b = /** @type {number} */ (data[i + 2]);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += lum;
      sumSq += lum * lum;
      if (colors.size < 5000) colors.add((r << 16) | (g << 8) | b);
    }
    const mean = sum / n;
    return { width: c.width, height: c.height, distinctColors: colors.size, lumStdDev: Math.sqrt(sumSq / n - mean * mean) };
  });
}

/**
 * Scrolls the grid by `stepPx` per animation frame for `frames` frames and
 * returns requestAnimationFrame intervals plus the grid's own draw times.
 * @param {import('playwright-core').Page} page
 * @param {number} frames
 * @param {number} stepPx
 */
async function scrollRun(page, frames, stepPx) {
  return page.evaluate(
    ({ frames, stepPx }) =>
      new Promise((resolve) => {
        const api = /** @type {any} */ (window).__keydiff;
        /** @type {number[]} */
        const intervals = [];
        let last = performance.now();
        let i = 0;
        const tick = () => {
          const now = performance.now();
          intervals.push(now - last);
          last = now;
          if (i++ >= frames) {
            intervals.sort((a, b) => a - b);
            const pct = (/** @type {number} */ p) => intervals[Math.min(intervals.length - 1, Math.ceil(p * intervals.length) - 1)];
            resolve({ frames: intervals.length, p50: pct(0.5), p95: pct(0.95), max: intervals[intervals.length - 1], grid: api.stats() });
            return;
          }
          api.scrollBy(stepPx);
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { frames, stepPx },
  );
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'keydiff-e2e-'));
  files = await makeDemo(dir, ROWS);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

after(async () => {
  await browser?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('diff page renders summary counts and a non-blank grid', async () => {
  const cli = await startCli(['diff', files.oldPath, files.newPath, '--key', 'order_id']);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  /** @type {string[]} */
  const consoleErrors = [];
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  try {
    await page.goto(cli.url);
    await page.waitForSelector('body[data-ready="1"]');
    const counts = {
      added: await page.textContent('#count-added'),
      removed: await page.textContent('#count-removed'),
      changed: await page.textContent('#count-changed'),
      unchanged: await page.textContent('#count-unchanged'),
    };
    console.log('summary counts in page:', counts);
    assert.deepEqual(counts, { added: '1,000', removed: '1,004', changed: '7,374', unchanged: '991,622' });

    // Wait until the first page of rows has been fetched and drawn.
    await page.waitForFunction(() => /** @type {any} */ (window).__keydiff.stats()?.cachedPages > 0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const pixels = await canvasStats(page);
    console.log('canvas pixels:', pixels);
    assert.ok(pixels.distinctColors > 20, 'canvas has text and tinted rows, not a flat fill');
    assert.ok(pixels.lumStdDev > 5, 'canvas luminance varies');

    const run = await scrollRun(page, 300, 66);
    console.log('diff scroll (headless, 300 frames, 3 rows/frame):', JSON.stringify(run));

    // Filter chips: only changed rows where `status` changed.
    await page.click('[data-column="3"]');
    await page.waitForFunction(() => document.getElementById('rows')?.textContent?.startsWith('1,987 changed rows'));
    assert.deepEqual(consoleErrors, []);
  } finally {
    await page.close();
    await cli.stop();
  }
});

test('view page filters, rejects bad SQL and scrolls deep into 1M rows', async () => {
  const cli = await startCli([files.oldPath]);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  /** @type {string[]} */
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  try {
    await page.goto(cli.url);
    await page.waitForSelector('body[data-ready="1"]');
    assert.equal(await page.textContent('#rows'), '1,000,000 rows of 1,000,000');

    await page.fill('#where', "region = 'EU' AND amount > 900");
    await page.click('#filter button[type="submit"]');
    await page.waitForFunction(() => /\(filtered\)/.test(document.getElementById('rows')?.textContent ?? ''));
    console.log('filtered:', await page.textContent('#rows'));

    await page.fill('#where', '1; DROP TABLE x');
    await page.click('#filter button[type="submit"]');
    await page.waitForSelector('#error:not([hidden])');
    console.log('rejected filter message:', await page.textContent('#error'));

    await page.click('#clear');
    await page.waitForFunction(() => document.getElementById('rows')?.textContent === '1,000,000 rows of 1,000,000');

    // Jump near the end (exercises the scaled scrollbar path: 22M px of content).
    await page.evaluate(() => /** @type {any} */ (window).__keydiff.scrollToRow(990_000));
    await page.waitForFunction(() => {
      const s = /** @type {any} */ (window).__keydiff.stats();
      return s && s.cachedPages > 0 && s.virtualTop > 21_000_000;
    });
    const run = await scrollRun(page, 300, 220);
    console.log('view scroll (headless, 300 frames, 10 rows/frame):', JSON.stringify(run));
    const pixels = await canvasStats(page);
    assert.ok(pixels.distinctColors > 20);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await page.close();
    await cli.stop();
  }
});
