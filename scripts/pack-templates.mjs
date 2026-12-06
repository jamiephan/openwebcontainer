// Pack the demo's starter projects (examples/demo/templates/<key>/) into one JSON file each:
//   { "path/to/file": "utf-8 text" | { "base64": "..." } }
// examples/demo/templates.js `unpackTemplate()` turns that back into a FileSystemTree.
//   node scripts/pack-templates.mjs <outdir>
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const templatesDir = path.join(root, 'examples/demo/templates');
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** `{ relativePath: contents }` for every file below `dir` (sorted, `/`-separated). */
export function packTemplate(dir) {
  const out = {};
  const walk = (rel) => {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(p);
        continue;
      }
      const buf = readFileSync(path.join(dir, p));
      let text = null;
      try {
        text = utf8.decode(buf);
      } catch {}
      out[p] = text !== null && !text.includes('\0') ? text : { base64: buf.toString('base64') };
    }
  };
  walk('');
  return out;
}

/** Write <outdir>/<key>.json for every template; returns the keys. */
export function packAll(outdir) {
  mkdirSync(outdir, { recursive: true });
  const keys = readdirSync(templatesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const key of keys) writeFileSync(path.join(outdir, `${key}.json`), JSON.stringify(packTemplate(path.join(templatesDir, key))));
  return keys;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outdir = path.resolve(process.argv[2] || path.join(root, 'dist/web/templates'));
  console.log(`packed ${packAll(outdir).length} templates → ${outdir}`);
}
