// End-to-end tests for the demo's starter templates (examples/demo/templates.js): each template
// with a `test` block is fetched like the demo does (dist/web/templates/<key>.json), mounted into
// its own folder, installed with the in-container npm, started with its own command, and its
// preview must render the expected text. Run with:
//   node tests/e2e/run.mjs --templates [--only <name>]
import assert from 'node:assert/strict';
import { templates, unpackTemplate } from '../../examples/demo/templates.js';

const run = (page, cmd, args = [], opts = {}) => page.evaluate(([c, a, o]) => window.run(c, a, o), [cmd, args, opts]);

export const templateTests = Object.entries(templates)
  .filter(([, t]) => t.test)
  .map(([key, t]) => ({
    name: `template: ${t.label} (${key})`,
    timeout: 420000,
    async fn(page) {
      const dir = `tpl-${key}`;
      // the page only has the API, so the decoder is passed in as source
      await page.evaluate(
        async ([key, mountPoint, unpack]) => {
          const packed = await (await fetch(`/templates/${key}.json`)).json();
          await window.wc.mount((0, eval)(`(${unpack})`)(packed), { mountPoint });
        },
        [key, dir, unpackTemplate.toString()],
      );
      if (!t.test.port) {
        const r = await run(page, 'sh', ['-c', t.command], { cwd: dir });
        assert.equal(r.code, 0, `${t.command} failed:\n${r.out.slice(-3000)}`);
        assert.ok(r.out.includes(t.test.expect), `output lacks "${t.test.expect}":\n${r.out.slice(-3000)}`);
        return;
      }
      // "npm install && npm run dev" -> install synchronously, then start in the background
      const [install, ...rest] = t.command.split('&&').map((s) => s.trim());
      const start = rest.join(' && ') || install;
      if (rest.length) {
        const r = await run(page, 'sh', ['-c', install], { cwd: dir });
        assert.equal(r.code, 0, `${install} failed:\n${r.out.slice(-3000)}`);
      }
      const url = await page.evaluate(
        ([cmd, cwd, port]) =>
          new Promise(async (resolve, reject) => {
            const off = window.wc.on('server-ready', (p, u) => p === port && (off(), resolve(u)));
            const proc = await window.wc.spawn('sh', ['-c', cmd], { cwd });
            window.__tpl = { proc, out: '' };
            proc.output.pipeTo(new WritableStream({ write: (d) => (window.__tpl.out += d) }));
            proc.exit.then((c) => reject(new Error(`exited with ${c} before listening:\n${window.__tpl.out.slice(-3000)}`)));
          }),
        [start, dir, t.test.port],
      );
      try {
        const text = await page.evaluate(
          ([u, expect]) =>
            new Promise((resolve) => {
              const f = document.createElement('iframe');
              f.id = 'tpl-frame';
              f.style.cssText = 'width:1000px;height:700px';
              f.src = u;
              document.body.appendChild(f);
              const t0 = Date.now();
              // text of the page including open shadow roots (web components such as Lit)
              const text = (n) => {
                if (n.nodeType === 3) return n.data;
                let s = n.shadowRoot ? text(n.shadowRoot) : '';
                for (const c of n.childNodes) s += text(c);
                return s;
              };
              const poll = () => {
                const body = f.contentDocument?.body ? text(f.contentDocument.body) : '';
                // generous: dev servers such as Next.js compile the page on the first request, which is slow
                // on a busy CI runner (a passing test resolves as soon as the text appears)
                if (body.includes(expect) || Date.now() - t0 > 60000) resolve(body);
                else setTimeout(poll, 500);
              };
              poll();
            }),
          [url, t.test.expect],
        );
        if (!text.includes(t.test.expect)) {
          const diag = await run(page, 'sh', ['-c', `ps; curl -s -m 5 http://localhost:${t.test.port}/; echo " [curl $?]"`]);
          assert.fail(`preview did not render "${t.test.expect}":\n${text.slice(0, 500)}\n--- server output ---\n${await page.evaluate(() => window.__tpl.out.slice(-3000))}\n--- ps / curl ---\n${diag.out}\n--- iframe ---\n${await page.evaluate(() => { const f = document.getElementById('tpl-frame'); return f.src + '\n' + (f.contentDocument?.documentElement?.outerHTML ?? '(cross-origin / no document)').slice(-1500); })}`);
        }
      } finally {
        // stop the dev server (the whole process group) so the next template can reuse the port
        await page.evaluate(async () => {
          document.getElementById('tpl-frame')?.remove();
          const { proc } = window.__tpl;
          proc.kill('SIGKILL');
          await Promise.race([proc.exit, new Promise((r) => setTimeout(r, 5000))]);
        });
      }
    },
  }));
