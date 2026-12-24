// End-to-end tests: boots OpenWebContainer in headless Chromium against a local
// `wrangler dev` (which serves dist/web and the Rust proxy worker on one origin).
//   node tests/e2e/run.mjs [--url http://127.0.0.1:8790] [--port 8790] [--only name] [--headed]
//                          [--core] [--stress] [--templates] [--examples] [--languages] [--all]
//                          [--workers N] [--retries N] [--verbose] [--web <site dir>]
// Suites: --core (default when no suite is given), --stress (core + slower npm/vite tests),
// --templates (every demo starter), --examples (examples/*/), --languages (tests/e2e/languages/*.mjs), --all (everything). Suites combine.
//
// Tests run in parallel on --workers pages (default: min(4, CPUs)). Each worker has its own
// browser, so its own Service Worker and its own booted WebContainer: tests on different
// workers share nothing; tests on the same worker run one after another.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { tests, stressTests } from './tests.mjs';
import { templateTests } from './templates.mjs';
import { exampleTests } from './examples.mjs';
import { languageTests } from './languages.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const opt = (n, d) => (has(n) ? argv[argv.indexOf(n) + 1] : d);
let base = opt('--url', null);
const only = opt('--only', null);
const retries = Number(opt('--retries', '0'));
let server = null;

// ---------------------------------------------------------------------------- test selection
const all = has('--all');
const suites = [];
if (all || has('--core') || has('--stress')) suites.push(...tests);
if (all || has('--stress')) suites.push(...stressTests);
if (all || has('--templates')) suites.push(...templateTests);
if (all || has('--examples')) suites.push(...exampleTests);
if (all || has('--languages')) suites.push(...languageTests);
if (!suites.length) suites.push(...tests);
// Longest first, so a slow test doesn't start last and leave the other workers idle.
const queue = suites.filter((t) => !only || t.name.includes(only)).sort((a, b) => (b.timeout || 60000) - (a.timeout || 60000));
const workers = Math.max(1, Math.min(queue.length, Number(opt('--workers', Math.min(4, os.availableParallelism?.() ?? os.cpus().length)))));

// ---------------------------------------------------------------------------- server
async function waitFor(url, ms = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timeout waiting for ${url}`);
}

if (!base) {
  const port = opt('--port', '8790');
  base = `http://127.0.0.1:${port}`;
  console.log(`▶ starting wrangler dev on ${base}`);
  // Run wrangler's JS entry with this node: portable (node_modules/.bin/wrangler is a .cmd shim on Windows).
  // The inspector port is derived from the port so several runs can share a machine.
  server = spawn(
    process.execPath,
    [
      path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--ip', '127.0.0.1', '--port', port,
      '--inspector-port', String(Number(port) + 1000), '--var', 'BLOCK_PRIVATE:false', ...(has('--web') ? ['--assets', path.resolve(opt('--web'))] : []), '--show-interactive-dev-session=false',
    ],
    { cwd: path.join(root, 'crates/owc-proxy'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } },
  );
  // Never leave wrangler running, whatever happens below (including a failed browser launch).
  process.on('exit', () => server.kill('SIGTERM'));
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  server.on('exit', (c) => {
    if (c) console.error('wrangler exited', c, log.slice(-3000));
  });
  await waitFor(`${base}/__owc/health`);
}

// ---------------------------------------------------------------------------- workers
// One browser per worker: if Chromium crashes, only that worker's current test fails, and the
// worker carries on with a new browser.
const launch = () => chromium.launch({ headless: !has('--headed') });

/** A fresh browser with the harness page loaded and a booted WebContainer. */
async function bootWorker(id) {
  const browser = await launch();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const consoleLines = [];
  page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));
  await page.goto(`${base}/test/index.html`);
  await page.waitForFunction(() => window.harnessReady);
  const t0 = Date.now();
  await page.evaluate(() => window.boot());
  console.log(`✔ worker ${id}: boot (${Date.now() - t0}ms)`);
  return { id, browser, ctx, page, consoleLines };
}

const runOne = (t, page) => {
  let timer;
  return Promise.race([
    t.fn(page, base),
    new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('timeout')), t.timeout || 60000))),
  ]).finally(() => clearTimeout(timer));
};

let pass = 0;
const failed = [];
const prefix = workers > 1 ? (w) => `[w${w.id}] ` : () => '';
const t0 = Date.now();

async function worker(id) {
  let w = await bootWorker(id);
  for (let t; (t = queue.shift()); ) {
    // --retries N re-runs a failed test up to N times (CI uses it to absorb network blips: some
    // tests talk to the real npm registry and example.com through the proxy).
    for (let attempt = 0; ; attempt++) {
      const start = Date.now();
      try {
        await runOne(t, w.page);
        pass++;
        console.log(`${prefix(w)}✔ ${t.name} (${Date.now() - start}ms)${attempt ? ` — passed on retry ${attempt}` : ''}`);
        break;
      } catch (e) {
        const first = String(e.message || e).split('\n')[0];
        // A timed-out test may still be running in the page; retry on a clean container.
        const fresh = async () => {
          await w.browser.close().catch(() => {});
          w = await bootWorker(id);
        };
        if (attempt < retries) {
          console.log(`${prefix(w)}↻ ${t.name} failed (${Date.now() - start}ms), retrying: ${first}`);
          await fresh();
          continue;
        }
        failed.push(t.name);
        const detail = String(e.stack || e).split('\n').slice(0, 60).join('\n   ');
        console.log(`${prefix(w)}✘ ${t.name} (${Date.now() - start}ms)\n   ${detail}`);
        if (process.env.GITHUB_ACTIONS) console.log(`::error title=e2e: ${t.name}::${first}`);
        if (has('--verbose') || w.consoleLines.length) console.log(`--- last browser console lines (worker ${id}) ---\n${w.consoleLines.slice(-15).join('\n')}`);
        await fresh();
        break;
      }
    }
  }
  await w.browser.close().catch(() => {});
}

console.log(`▶ ${queue.length} tests on ${workers} worker${workers > 1 ? 's' : ''}`);
await Promise.all(Array.from({ length: workers }, (_, i) => worker(i + 1)));
console.log(`\n${pass} passed, ${failed.length} failed in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
if (failed.length) console.log(`failed:\n  ${failed.join('\n  ')}`);
process.exit(failed.length ? 1 : 0);
