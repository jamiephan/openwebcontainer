import def, { x as renamed, counter, inc } from './a.mjs';
import * as A from './a.mjs';
import cjs, { named as cjsNamed } from './dep.cjs';
import data from './data.json' with { type: 'json' };
import path, { join } from 'node:path';
import { cycleA } from './cycle-a.mjs';
export * from './c.mjs';
export { x as reX, default as aDefault } from './a.mjs';
export * as starNs from './c.mjs';
export const { de: structured, ar: [first] } = { de: 'd', ar: [7] };
export default class Thing { static hi() { return 'thing:' + renamed; } }
export const shadow = (() => { const counter = 'local'; return counter; })();
export function live() { inc(); return counter; }
export const objShorthand = { renamed, counter };
export const meta = { url: import.meta.url.startsWith('file://'), filename: import.meta.filename.endsWith('lib.mjs'), dirname: typeof import.meta.dirname };
export const viaDynamic = () => import('./c.mjs').then((m) => m.onlyNamed);
export const misc = [def(), A.x, cjs.named, cjsNamed, data.n, path.sep, join('a', 'b'), cycleA()];
