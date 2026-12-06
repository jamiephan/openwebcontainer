// End-to-end tests: boots OpenWebContainer in headless Chromium against a local
// `wrangler dev` (which serves dist/web and the Rust proxy worker on one origin).
//   node tests/e2e/run.mjs [--url http://127.0.0.1:8790] [--only name] [--headed]
//                          [--templates | --examples | --stress]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tests, stressTests } from './tests.mjs';
import { templateTests } from './templates.mjs';
import { exampleTests } from './examples.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
let base = opt('--url', null);
const only = opt('--only', null);
let server = null;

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
  server = spawn(process.execPath, [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--ip', '127.0.0.1', '--port', port, '--var', 'BLOCK_PRIVATE:false', '--show-interactive-dev-session=false'], {
    cwd: path.join(root, 'crates/owc-proxy'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: '1' },
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  server.on('exit', (c) => {
    if (c) console.error('wrangler exited', c, log.slice(-3000));
  });
  await waitFor(`${base}/__owc/health`);
}

const browser = await chromium.launch({ headless: !argv.includes('--headed') });
const ctx = await browser.newContext();
const page = await ctx.newPage();
const consoleLines = [];
page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));
await page.goto(`${base}/test/index.html`);
await page.waitForFunction(() => window.harnessReady);
const t0 = Date.now();
await page.evaluate(async () => {
  window.wc = await window.WebContainer.boot();
});
console.log(`✔ boot (${Date.now() - t0}ms)`);

let pass = 0;
let fail = 0;
// --retries N re-runs a failed test up to N times (CI uses it to absorb network blips: some
// tests talk to the real npm registry and example.com through the proxy).
const retries = Number(opt('--retries', '0'));
const runOne = (t) =>
  Promise.race([t.fn(page, base), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), t.timeout || 60000))]);
const selected = argv.includes('--templates') ? templateTests : argv.includes('--examples') ? exampleTests : argv.includes('--stress') ? [...tests, ...stressTests] : tests;
for (const t of selected) {
  if (only && !t.name.includes(only)) continue;
  for (let attempt = 0; ; attempt++) {
    const start = Date.now();
    try {
      await runOne(t);
      pass++;
      console.log(`✔ ${t.name} (${Date.now() - start}ms)${attempt ? ` — passed on retry ${attempt}` : ''}`);
      break;
    } catch (e) {
      const detail = String(e.stack || e).split('\n').slice(0, 60).join('\n   ');
      if (attempt < retries) {
        console.log(`↻ ${t.name} failed (${Date.now() - start}ms), retrying: ${String(e.message || e).split('\n')[0]}`);
        continue;
      }
      fail++;
      console.log(`✘ ${t.name} (${Date.now() - start}ms)\n   ${detail}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::error title=e2e: ${t.name}::${String(e.message || e).split('\n')[0]}`);
      if (argv.includes('--verbose')) console.log(consoleLines.slice(-30).join('\n'));
      break;
    }
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fail && consoleLines.length) console.log('--- last browser console lines ---\n' + consoleLines.slice(-15).join('\n'));
await browser.close();
if (server) server.kill('SIGTERM');
process.exit(fail ? 1 : 0);
