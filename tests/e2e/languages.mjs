// End-to-end tests of the language packages: every tests/e2e/languages/<name>.mjs exports
// `tests` in the same shape as tests.mjs. Run with:
//   node tests/e2e/run.mjs --languages [--only <name>]
import { readdirSync } from 'node:fs';

const files = readdirSync(new URL('./languages/', import.meta.url)).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).sort();
const modules = await Promise.all(files.map((f) => import(`./languages/${f}`)));
export const languageTests = modules.flatMap((m, i) => m.tests.map((t) => ({ ...t, name: `${files[i].slice(0, -4)}: ${t.name}` })));
