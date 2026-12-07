// Ad-hoc debugging: boot a container, run a scenario file exporting `default async (page, h) => {}`.
//   node tests/e2e/debug.mjs path/to/scenario.mjs [--url http://127.0.0.1:8790]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
let base = argv.includes('--url') ? argv[argv.indexOf('--url') + 1] : null;
let server;
if (!base) {
  base = 'http://127.0.0.1:8791';
  server = spawn(path.join(root, 'node_modules/.bin/wrangler'), ['dev', '--ip', '127.0.0.1', '--port', '8791', '--var', 'BLOCK_PRIVATE:false', '--show-interactive-dev-session=false'], { cwd: path.join(root, 'crates/owc-proxy'), stdio: 'ignore' });
  for (let i = 0; i < 240; i++) { try { if ((await fetch(base + '/__owc/health')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 500)); }
}
const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`[browser ${m.type()}] ${m.text()}`); });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(base + '/test/index.html');
await page.waitForFunction(() => window.harnessReady);
await page.evaluate(async () => { window.wc = await window.WebContainer.boot(); });
const h = {
  run: (cmd, args = [], opts = {}) => page.evaluate(([c, a, o]) => window.run(c, a, o), [cmd, args, opts]),
  // start a long-running process; returns a getter for its output
  start: async (cmd, args = [], opts = {}) => {
    const id = Math.random().toString(36).slice(2);
    await page.evaluate(([c, a, o, id]) => { window['out_' + id] = ''; window.wc.spawn(c, a, o).then((p) => { window['proc_' + id] = p; p.output.pipeTo(new WritableStream({ write: (d) => (window['out_' + id] += d) })); p.exit.then((code) => (window['exit_' + id] = code)); }); }, [cmd, args, opts, id]);
    return { out: () => page.evaluate((id) => window['out_' + id], id), exit: () => page.evaluate((id) => window['exit_' + id], id), kill: () => page.evaluate((id) => window['proc_' + id]?.kill(), id) };
  },
  mount: (tree, mp) => page.evaluate(([t, m]) => window.wc.mount(t, m ? { mountPoint: m } : undefined), [tree, mp]),
  ps: () => page.evaluate(() => window.wc.stats().then((s) => s.processes)),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
try {
  const mod = await import(pathToFileURL(path.resolve(argv[0])).href);
  await mod.default(page, h);
} catch (e) { console.log('scenario error:', e); }
await browser.close();
server?.kill();
