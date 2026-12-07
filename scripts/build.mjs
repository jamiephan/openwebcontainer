// Build OpenWebContainer: wasm (via wasm-pack) + JS bundles (via esbuild) + demo site.
//   node scripts/build.mjs [--skip-wasm] [--dev]
import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { packAll } from './pack-templates.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = path.join(root, 'packages/openwebcontainer');
const dist = path.join(pkg, 'dist');
const web = path.join(root, 'dist/web');
const args = process.argv.slice(2);
const dev = args.includes('--dev');

if (!args.includes('--skip-wasm')) {
  console.log('▶ wasm-pack build (owc-wasm)');
  execSync(`wasm-pack build crates/owc-wasm --target web --out-dir ../../packages/openwebcontainer/wasm ${dev ? '--dev' : '--release'} --no-pack`, { cwd: root, stdio: 'inherit' });
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const common = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  sourcemap: dev ? 'inline' : false,
  minify: !dev,
  keepNames: true,
  legalComments: 'none',
  logLevel: 'warning',
  define: { global: 'globalThis' },
};

const nodeShims = {
  name: 'owc-node-shims',
  setup(b) {
    const map = { events: 'src/node/events.js', 'process/': 'src/runtime/process-core.js', process: 'src/runtime/process-core.js' };
    b.onResolve({ filter: /^(events|process\/?)$/ }, (a) => ({ path: path.join(pkg, map[a.path]) }));
  },
};

console.log('▶ esbuild: openwebcontainer.js (API), owc-kernel.js (kernel worker), owc-runtime.js (process worker), owc-sw.js (service worker)');
await Promise.all([
  build({ ...common, entryPoints: [path.join(pkg, 'src/index.js')], format: 'esm', outfile: path.join(dist, 'openwebcontainer.js') }),
  build({ ...common, entryPoints: [path.join(pkg, 'src/kernel-worker.js')], format: 'esm', outfile: path.join(dist, 'owc-kernel.js') }),
  build({ ...common, entryPoints: [path.join(pkg, 'src/runtime/worker.js')], format: 'esm', outfile: path.join(dist, 'owc-runtime.js'), plugins: [nodeShims], minify: false }),
  build({ ...common, keepNames: false, entryPoints: [path.join(pkg, 'src/sw.js')], format: 'iife', outfile: path.join(dist, 'owc-sw.js') }),
]);
cpSync(path.join(pkg, 'wasm/owc_wasm_bg.wasm'), path.join(dist, 'owc_wasm_bg.wasm'));
// node:sqlite: the official SQLite build, loaded by processes on first use (see src/node/_sqlite_wasm.js).
cpSync(path.join(root, 'node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm'), path.join(dist, 'owc-sqlite3.wasm'));
cpSync(path.join(pkg, 'src/index.d.ts'), path.join(dist, 'index.d.ts'));

console.log('▶ demo site → dist/web');
rmSync(web, { recursive: true, force: true });
mkdirSync(web, { recursive: true });
cpSync(dist, web, { recursive: true });
// demo.js + demo.css (Monaco's styles and the codicon font) + Monaco's language workers, all
// self-hosted: the page is cross-origin isolated (COEP require-corp), so nothing comes from a CDN.
const monacoEsm = path.join(root, 'node_modules/monaco-editor/esm/vs');
const monacoWorkers = {
  'editor.worker': 'editor/editor.worker.js',
  'json.worker': 'language/json/json.worker.js',
  'css.worker': 'language/css/css.worker.js',
  'html.worker': 'language/html/html.worker.js',
  'ts.worker': 'language/typescript/ts.worker.js',
};
await build({
  ...common,
  entryPoints: [
    { in: path.join(root, 'examples/demo/main.js'), out: 'demo' },
    ...Object.entries(monacoWorkers).map(([out, src]) => ({ in: path.join(monacoEsm, src), out: `monaco/${out}` })),
  ],
  format: 'esm',
  outdir: web,
  assetNames: 'assets/[name]-[hash]',
  external: ['./openwebcontainer.js'],
  loader: { '.css': 'css', '.ttf': 'file' },
});
for (const f of ['index.html', 'style.css', 'favicon.svg']) {
  if (existsSync(path.join(root, 'examples/demo', f))) cpSync(path.join(root, 'examples/demo', f), path.join(web, f));
}
const templateKeys = packAll(path.join(web, 'templates'));

// The small examples (examples/<name>/): bundle each main.js, pointing `openwebcontainer` at the
// built API at the site root, and copy the HTML. Served at /examples/.
const examples = readdirSync(path.join(root, 'examples'), { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== 'demo' && existsSync(path.join(root, 'examples', e.name, 'main.js')))
  .map((e) => e.name);
const owcExternal = {
  name: 'owc-external',
  setup(b) {
    b.onResolve({ filter: /^openwebcontainer$/ }, () => ({ path: '/openwebcontainer.js', external: true }));
  },
};
await build({
  ...common,
  minify: false,
  entryPoints: examples.map((name) => ({ in: path.join(root, 'examples', name, 'main.js'), out: `${name}/main` })),
  format: 'esm',
  outdir: path.join(web, 'examples'),
  plugins: [owcExternal],
});
for (const f of ['index.html', 'style.css', 'code-view.js']) cpSync(path.join(root, 'examples', f), path.join(web, 'examples', f));
for (const name of examples) {
  const dir = path.join(root, 'examples', name);
  // The example's own source files, shown next to it by code-view.js: main.js first, then index.html.
  // Files other than main.js (which is bundled) are served as they are, e.g. code that main.js
  // fetches and mounts into the container.
  const order = (f) => ['main.js', 'index.html'].indexOf(f) >>> 0;
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  for (const f of names) if (f !== 'main.js') cpSync(path.join(dir, f), path.join(web, 'examples', name, f));
  const files = Object.fromEntries(names.map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
  writeFileSync(path.join(web, 'examples', name, 'sources.json'), JSON.stringify({ files }));
}
cpSync(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'), path.join(web, 'xterm.css'));
if (existsSync(path.join(root, 'tests/e2e/fixtures'))) cpSync(path.join(root, 'tests/e2e/fixtures'), path.join(web, 'test'), { recursive: true });
writeFileSync(
  path.join(web, '_headers'),
  `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin

/owc-sw.js
  Service-Worker-Allowed: /
  Cache-Control: no-cache
`,
);
const kib = (files) => files.map((f) => `${f} ${(readFileSync(path.join(web, f)).length / 1024).toFixed(0)} KiB`).join(', ');
console.log('✔ built:', kib(['openwebcontainer.js', 'owc-kernel.js', 'owc-runtime.js', 'owc-sw.js', 'owc_wasm_bg.wasm', 'owc-sqlite3.wasm']));
console.log('✔ demo:', kib(['demo.js', 'demo.css', ...Object.keys(monacoWorkers).map((w) => `monaco/${w}.js`)]));
console.log(`✔ ${templateKeys.length} templates, examples: ${examples.join(', ')}`);
