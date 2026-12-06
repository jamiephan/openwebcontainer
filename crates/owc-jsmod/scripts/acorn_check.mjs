#!/usr/bin/env node
// Parser-based ground-truth check of owc-jsmod's ESM analysis (imports,
// import.meta, top-level await) using acorn ASTs.
//
// Setup: npm install --prefix /tmp/jsmod-oracle acorn acorn-walk
//        cargo build --release -p owc-jsmod --example jsmod_dump
// Run:   node crates/owc-jsmod/scripts/acorn_check.mjs [--corpus /tmp/jsmod-corpus/pkgs]
//          [--oracle /tmp/jsmod-oracle] [--bin target/release/examples/jsmod_dump]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const corpus = opt('--corpus', '/tmp/jsmod-corpus/pkgs');
const oracle = opt('--oracle', '/tmp/jsmod-oracle');
const bin = opt('--bin', join(repoRoot, 'target/release/examples/jsmod_dump'));
const require = createRequire(join(oracle, 'x.js'));
const acorn = require('acorn');
const walk = require('acorn-walk');

function files(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (/\.(m|c)?js$/.test(e.name) && statSync(p).size < 20e6) out.push(p);
  }
  return out;
}

function truth(src) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const imports = [];
  let meta = false, tla = false;
  const lit = (n) => n && (n.type === 'Literal' && typeof n.value === 'string' ? n.value
    : n.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis[0].value.cooked : undefined);
  walk.full(ast, (n) => {
    if (n.type === 'ImportDeclaration') imports.push([n.start, 'static', n.source.value]);
    else if ((n.type === 'ExportAllDeclaration' || n.type === 'ExportNamedDeclaration') && n.source) imports.push([n.start, 'export', n.source.value]);
    else if (n.type === 'ImportExpression') { const v = lit(n.source); if (v !== undefined) imports.push([n.start, 'dynamic', v]); }
    else if (n.type === 'MetaProperty' && n.meta.name === 'import') meta = true;
  });
  // top-level await: AwaitExpression / for-await not inside a function
  const visit = (node, inFn) => {
    if (!node || typeof node.type !== 'string') return;
    if (/Function/.test(node.type)) inFn = true;
    if (!inFn && (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await))) tla = true;
    if (node.type === 'StaticBlock' || node.type === 'PropertyDefinition') inFn = true;
    for (const k in node) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach((c) => visit(c, inFn));
      else if (v && typeof v.type === 'string') visit(v, inFn);
    }
  };
  visit(ast, false);
  imports.sort((a, b) => a[0] - b[0]);
  return { imports: imports.map(([, k, s]) => [k, s]), meta, tla };
}

const list = files(corpus).sort();
const r = spawnSync(bin, ['analyze'], { input: list.join('\n'), maxBuffer: 1 << 30, encoding: 'utf8' });
const mine = new Map(r.stdout.split('\n').filter(Boolean).map((l) => { const j = JSON.parse(l); return [j.file, j]; }));
const st = { modules: 0, imports: 0, meta: 0, tla: 0, tlaTrue: 0, tlaFP: 0, tlaFN: 0, mineErr: 0 };
const diffs = [];
for (const f of list) {
  const src = readFileSync(f, 'utf8');
  let t;
  try { t = truth(src); } catch { continue; }
  st.modules++;
  const m = mine.get(f);
  if (!m || !m.esm.ok) { st.mineErr++; diffs.push(`MINE-ERR ${f}`); continue; }
  const eq = JSON.stringify(m.esm.imports) === JSON.stringify(t.imports);
  if (eq) st.imports++; else if (diffs.length < 40) diffs.push(`IMPORTS ${f}\n  mine:  ${JSON.stringify(m.esm.imports).slice(0, 400)}\n  acorn: ${JSON.stringify(t.imports).slice(0, 400)}`);
  if (m.esm.meta === t.meta) st.meta++; else diffs.push(`META ${f} mine=${m.esm.meta} acorn=${t.meta}`);
  if (t.tla) st.tlaTrue++;
  if (m.esm.tla === t.tla) st.tla++;
  else { if (m.esm.tla) st.tlaFP++; else st.tlaFN++; if (diffs.length < 80) diffs.push(`TLA ${f} mine=${m.esm.tla} acorn=${t.tla}`); }
}
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(3) + '%' : 'n/a');
console.log(`files acorn parses as modules: ${st.modules}`);
console.log(`imports (kind+specifier, ordered) agree: ${st.imports} (${pct(st.imports, st.modules)}); import.meta agree ${pct(st.meta, st.modules)}; owc lex errors ${st.mineErr}`);
console.log(`top-level await agree: ${st.tla} (${pct(st.tla, st.modules)}); files with TLA: ${st.tlaTrue}; false positives ${st.tlaFP}, false negatives ${st.tlaFN}`);
console.log(diffs.slice(0, 40).join('\n'));
