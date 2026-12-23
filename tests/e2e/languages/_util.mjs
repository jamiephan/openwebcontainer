/** Helpers shared by the language tests. */
export const run = (page, cmd, args = [], opts = {}) => page.evaluate(([c, a, o]) => window.run(c, a, o), [cmd, args, opts]);
export const sh = (page, script, opts) => run(page, 'jsh', ['-c', script], opts);
export const file = (contents) => ({ file: { contents } });
export const mount = (page, tree, mountPoint) => page.evaluate(([t, m]) => window.wc.mount(t, m ? { mountPoint: m } : undefined), [tree, mountPoint]);

/** Start a server, wait for `port`, call `fn(previewUrl)`, then kill it. Fails with its output if it exits early. */
export async function withServer(page, command, port, fn, opts = {}) {
  const url = await page.evaluate(
    ([command, port, opts]) =>
      new Promise((resolve, reject) => {
        const off = window.wc.on('server-ready', (p, u) => p === port && (off(), resolve(u)));
        window.wc.spawn('jsh', ['-c', command], opts).then((proc) => {
          const srv = (window.__srv = { proc, out: '' });
          proc.output.pipeTo(new WritableStream({ write: (d) => void (srv.out += d) }));
          proc.exit.then((c) => reject(new Error(`"${command}" exited with ${c}:\n${srv.out.slice(-3000)}`)));
        }, reject);
      }),
    [command, port, opts],
  );
  try {
    return await fn(url);
  } catch (e) {
    e.message += `\n--- server output ---\n${await page.evaluate(() => window.__srv.out.slice(-3000))}`;
    throw e;
  } finally {
    await page.evaluate(async () => {
      window.__srv.proc.kill('SIGKILL');
      await Promise.race([window.__srv.proc.exit, new Promise((r) => setTimeout(r, 5000))]);
    });
  }
}
/** Fetch a preview URL from the page: `{ status, text }`. */
export const get = (page, url, init) => page.evaluate(async ([u, i]) => { const r = await fetch(u, i); return { status: r.status, text: await r.text() }; }, [url, init]);
