// Build language packages on their own, into a copy of the built site:
//   node scripts/languages.mjs python [ruby …] --web /tmp/web-python
//   node tests/e2e/run.mjs --languages --only python --web /tmp/web-python
//
// Language packages (packages/<name>/, every workspace with a build.mjs). Each build.mjs default
// exports `async build({ pkg, dist, root, common, dev, gzip })` and fills `dist` with:
//   index.js      exports a function named after the package that returns a LanguagePackage
//   index.d.ts
//   launcher.js   CommonJS script that runs in the container (see packages/nodejs/src/runtime/host.js)
//   …             the language runtime's own files, `*.gz` when over the 25 MiB limit of static hosts
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packages = path.join(root, 'packages');
/** Cloudflare's limit for one static asset. */
const MAX_ASSET = 25 * 1024 * 1024;

export const languageNames = readdirSync(packages).filter((n) => existsSync(path.join(packages, n, 'build.mjs')));

/** Write `<to>` as the gzipped contents of file `from`. */
const gzip = (from, to) => writeFileSync(to, gzipSync(readFileSync(from), { level: 9 }));

const filesIn = (dir) => readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => statSync(f).isFile());

/** esbuild options shared by every bundle. */
export const commonOptions = (dev) => ({
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  sourcemap: dev ? 'inline' : false,
  minify: !dev,
  keepNames: true,
  legalComments: 'none',
  logLevel: 'warning',
  define: { global: 'globalThis' },
});

export async function buildLanguages({ common, dev, only }) {
  const names = languageNames.filter((n) => !only || only.includes(n));
  return Promise.all(
    names.map(async (name) => {
      const pkg = path.join(packages, name);
      const dist = path.join(pkg, 'dist');
      rmSync(dist, { recursive: true, force: true });
      mkdirSync(dist, { recursive: true });
      const { default: build } = await import(pathToFileURL(path.join(pkg, 'build.mjs')));
      await build({ pkg, dist, root, common, dev, gzip });
      const files = filesIn(dist);
      const large = files.filter((f) => statSync(f).size > MAX_ASSET);
      if (large.length) throw new Error(`over the 25 MiB asset limit, use gzip(): ${large.join(', ')}`);
      const mib = files.reduce((n, f) => n + statSync(f).size, 0) / 1024 / 1024;
      console.log(`▶ @openwebcontainer/${name}: ${mib.toFixed(1)} MiB`);
      return { name, dist };
    }),
  );
}

/** Copy built language packages into a site, as /lang/<name>/, and list them in /lang/index.json. */
export function publishLanguages(built, web) {
  rmSync(path.join(web, 'lang'), { recursive: true, force: true });
  mkdirSync(path.join(web, 'lang'), { recursive: true });
  for (const l of built) cpSync(l.dist, path.join(web, 'lang', l.name), { recursive: true });
  writeFileSync(path.join(web, 'lang/index.json'), JSON.stringify(built.map((l) => l.name)));
}

/** esbuild plugin: the site's pages import the built packages, served next to them. */
export const workspaceImports = {
  name: 'owc-workspace',
  setup(b) {
    b.onResolve({ filter: /^@openwebcontainer\/[a-z]+$/ }, (a) => {
      const name = a.path.split('/')[1];
      return { path: name === 'nodejs' ? '/openwebcontainer.js' : `/lang/${name}/index.js`, external: true };
    });
  },
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--web');
  const web = at >= 0 ? path.resolve(args.splice(at, 2)[1]) : null;
  const dev = args.includes('--dev');
  const only = args.filter((a) => !a.startsWith('--'));
  const built = await buildLanguages({ common: commonOptions(dev), dev, only: only.length ? only : undefined });
  if (web) {
    cpSync(path.join(root, 'dist/web'), web, { recursive: true });
    publishLanguages(built, web);
  }
}
