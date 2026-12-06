// Entry point so `node --test packages/openwebcontainer/test/node-polyfills/`
// (a directory argument, which Node resolves to this index.js) runs every
// *.test.mjs file here. When this file is matched directly by a glob/default
// test pattern it does nothing, so tests are not run twice.
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === here || entry === `${here}${path.sep}`) {
  for (const f of readdirSync(here).filter((n) => n.endsWith('.test.mjs')).sort()) {
    await import(pathToFileURL(path.join(here, f)).href);
  }
}
