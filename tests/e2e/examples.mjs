// End-to-end tests for the small examples (examples/<name>/, served at /examples/<name>/ by the
// build). Each example sets <body data-status="done|error"> when it finishes. Each one runs in
// its own browser context: a fresh origin state, so its container and Service Worker client do not
// share anything with the harness page or the previous example. Run with:
//   node tests/e2e/run.mjs --examples [--only <name>]
import assert from 'node:assert/strict';

const examples = {
  'hello-node': {},
  languages: { timeout: 180000 },
  'express-preview': { timeout: 180000 },
  filesystem: {},
  processes: {},
  'vite-hmr': { timeout: 300000 },
  sqlite: {},
  'code-runner': {},
  typescript: { timeout: 180000 },
  persistence: {
    // reload: the project comes back from IndexedDB and the counter goes up
    async after(page) {
      const visits = Number(await page.textContent('#visits'));
      await page.reload();
      await page.waitForFunction(() => document.body.dataset.status, null, { timeout: 30000 });
      assert.equal(Number(await page.textContent('#visits')), visits + 1);
    },
  },
  'upload-download': {
    // upload a file through the file picker; it shows up in the table
    async after(page) {
      await page.setInputFiles('#pick', { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes\n\none\ntwo\n') });
      await page.waitForFunction(() => [...document.querySelectorAll('#files tr')].some((tr) => tr.cells[0].textContent === 'notes.md' && tr.cells[2].textContent === '4 lines'), null, { timeout: 15000 });
    },
  },
  prettier: { timeout: 180000 },
  'esbuild-bundle': { timeout: 180000 },
  'node-test': {},
  websocket: { timeout: 180000 },
  'worker-threads': { timeout: 120000 },
  terminal: {
    // type a command into the shell and wait for xterm to render its output
    async after(page) {
      await page.evaluate(() => window.shell.write('echo "sum=$((40 + 2))"\r'));
      await page.waitForFunction(() => document.querySelector('.xterm-rows')?.innerText.includes('sum=42'), null, { timeout: 15000 });
    },
  },
};

export const exampleTests = Object.entries(examples).map(([name, { timeout = 60000, after }]) => ({
  name: `example: ${name}`,
  timeout,
  async fn(page, base) {
    const ctx = await page.context().browser().newContext();
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    try {
      await p.goto(`${base}/examples/${name}/`);
      await p.waitForFunction(() => document.body.dataset.status, null, { timeout: timeout - 5000 });
      const status = await p.evaluate(() => document.body.dataset.status);
      const log = await p.evaluate(() => document.getElementById('log')?.innerText ?? '');
      assert.equal(status, 'done', `example reported "${status}":\n${log.slice(-3000)}\n${errors.join('\n')}`);
      if (after) await after(p);
    } finally {
      await ctx.close();
    }
  },
}));
