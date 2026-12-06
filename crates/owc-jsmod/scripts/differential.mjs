#!/usr/bin/env node
// Differential test of owc-jsmod against es-module-lexer and cjs-module-lexer.
//
// Setup (nothing is installed into the repo):
//   npm install --prefix /tmp/jsmod-oracle es-module-lexer cjs-module-lexer
//   mkdir -p /tmp/jsmod-corpus/tgz /tmp/jsmod-corpus/pkgs
//   # download some npm tarballs, e.g.
//   curl -sfL https://registry.npmjs.org/react/-/react-18.3.1.tgz -o /tmp/jsmod-corpus/tgz/react.tgz
//   for f in /tmp/jsmod-corpus/tgz/*.tgz; do n=$(basename $f .tgz); mkdir -p /tmp/jsmod-corpus/pkgs/$n; \
//     tar xzf $f -C /tmp/jsmod-corpus/pkgs/$n; done
//   cargo build --release -p owc-jsmod --example jsmod_dump
//
// Run:
//   node --experimental-vm-modules crates/owc-jsmod/scripts/differential.mjs \
//     [--corpus /tmp/jsmod-corpus/pkgs] [--oracle /tmp/jsmod-oracle] \
//     [--bin target/release/examples/jsmod_dump] [--report /tmp/jsmod-diff-report.txt] \
//     [--rewrite-check]   # also verify rewritten output still parses (needs --experimental-vm-modules)
//     [--mine-jsonl f]    # use precomputed owc-jsmod results instead of running --bin
//     [--assert 99.9]     # exit 1 if ESM or CJS agreement (% of files) is below the threshold
//
// `cargo test -p owc-jsmod --test differential` runs this automatically when the
// oracle and corpus directories exist (otherwise it skips).
//
// Exit code 0 unless --assert fails; see summary on stdout.

import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const corpus = opt('--corpus', '/tmp/jsmod-corpus/pkgs');
const oracle = opt('--oracle', '/tmp/jsmod-oracle');
const bin = opt('--bin', join(repoRoot, 'target/release/examples/jsmod_dump'));
const reportPath = opt('--report', '/tmp/jsmod-diff-report.txt');
const rewriteCheck = args.includes('--rewrite-check');
const maxReport = Number(opt('--max-report', '60'));

const require = createRequire(join(oracle, 'x.js'));
const cjsLexer = require('cjs-module-lexer');
const { init: esInit, parse: esParse } = await import(
  join(oracle, 'node_modules/es-module-lexer/dist/lexer.js')
);
await esInit();
let cjsWasm = null;
try {
  cjsWasm = require(join(oracle, 'node_modules/cjs-module-lexer/dist/lexer.js'));
  cjsWasm.initSync?.();
} catch {}

function walk(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(m|c)?js$/.test(e.name) && !e.name.endsWith('.d.js')) {
      try {
        if (statSync(p).size < 20e6) out.push(p);
      } catch {}
    }
  }
  return out;
}

const mineJsonl = opt('--mine-jsonl', null);
const assertPct = opt('--assert', null);
const t0 = Date.now();
let mineText, files;
if (mineJsonl) {
  // Results precomputed (e.g. by tests/differential.rs); the file list comes from them.
  mineText = readFileSync(mineJsonl, 'utf8');
  files = mineText.split('\n').filter(Boolean).map((l) => JSON.parse(l).file);
} else {
  files = walk(corpus, []).sort();
  const r = spawnSync(bin, ['analyze'], { input: files.join('\n'), maxBuffer: 1 << 30, encoding: 'utf8' });
  if (r.status !== 0) {
    console.error('dump failed', r.stderr);
    process.exit(1);
  }
  mineText = r.stdout;
}
console.log(`corpus: ${files.length} files`);
const mineTime = Date.now() - t0;
const mine = new Map();
for (const line of mineText.split('\n')) {
  if (!line) continue;
  const j = JSON.parse(line);
  mine.set(j.file, j);
}

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const report = [];
const stats = {
  files: 0,
  esmBothOk: 0, esmAgree: 0, esmOracleErrMineOk: 0, esmMineErrOracleOk: 0, esmBothErr: 0,
  esmImportsAgree: 0, esmHmsAgree: 0, esmMetaAgree: 0,
  esmModuleFiles: 0, esmModuleAgree: 0,
  cjsAgree: 0, cjsSetAgree: 0, cjsNonEmpty: 0, cjsNonEmptyAgree: 0, cjsWasmAgree: 0,
};
let oracleTime = 0;
for (const f of files) {
  const m = mine.get(f);
  if (!m) continue;
  stats.files++;
  const src = readFileSync(f, 'utf8');
  const t1 = Date.now();
  // ---- ESM
  let o = null, oErr = null;
  try {
    const [imps, , , hms] = esParse(src);
    const list = [];
    let meta = false;
    for (const i of imps) {
      if (i.type === 'static' || i.type === 'reexport-star') list.push(['static', i.specifier]);
      else if (i.type === 'dynamic' && typeof i.specifier === 'string' && !i.glob) list.push(['dynamic', i.specifier]);
      else if (i.type === 'import-meta') meta = true;
    }
    o = { imports: list, hms, meta };
  } catch (e) {
    oErr = e.message;
  }
  // ---- CJS
  let oc;
  try {
    oc = cjsLexer.parse(src);
  } catch {
    oc = { exports: [], reexports: [] };
  }
  let ocw = null;
  if (cjsWasm) {
    try {
      ocw = cjsWasm.parse(src);
    } catch {
      ocw = { exports: [], reexports: [] };
    }
  }
  oracleTime += Date.now() - t1;

  if (o && m.esm.ok) {
    stats.esmBothOk++;
    const mi = m.esm.imports.map(([k, s]) => [k === 'export' ? 'static' : k, s]);
    const impOk = eq(mi, o.imports);
    const hmsOk = m.esm.hms === o.hms;
    const metaOk = m.esm.meta === o.meta;
    if (impOk) stats.esmImportsAgree++;
    if (hmsOk) stats.esmHmsAgree++;
    if (metaOk) stats.esmMetaAgree++;
    if (o.hms) {
      stats.esmModuleFiles++;
      if (impOk && hmsOk && metaOk) stats.esmModuleAgree++;
    }
    if (impOk && hmsOk && metaOk) stats.esmAgree++;
    else if (report.length < maxReport)
      report.push(`ESM DIFF ${f}\n  mine:   ${JSON.stringify({ imports: mi, hms: m.esm.hms, meta: m.esm.meta })}\n  oracle: ${JSON.stringify(o)}`);
  } else if (o && !m.esm.ok) {
    stats.esmMineErrOracleOk++;
    if (report.length < maxReport) report.push(`ESM MINE-ERR ${f}: ${m.esm.err} (oracle hms=${o.hms}, ${o.imports.length} imports)`);
  } else if (!o && m.esm.ok) {
    stats.esmOracleErrMineOk++;
  } else stats.esmBothErr++;

  const mc = m.cjs;
  const ocSorted = { exports: [...oc.exports].sort(), reexports: [...oc.reexports].sort() };
  const mcSorted = { exports: [...mc.exports].sort(), reexports: [...mc.reexports].sort() };
  if (eq(mc, { exports: oc.exports, reexports: oc.reexports })) stats.cjsAgree++;
  else if (report.length < maxReport)
    report.push(`CJS DIFF ${f}\n  mine:   ${JSON.stringify(mc).slice(0, 600)}\n  oracle: ${JSON.stringify(oc).slice(0, 600)}`);
  if (eq(mcSorted, ocSorted)) stats.cjsSetAgree++;
  if (oc.exports.length || oc.reexports.length) {
    stats.cjsNonEmpty++;
    if (eq(mcSorted, ocSorted)) stats.cjsNonEmptyAgree++;
  }
  if (ocw && eq(mcSorted, { exports: [...ocw.exports].sort(), reexports: [...ocw.reexports].sort() })) stats.cjsWasmAgree++;
}

const pct = (a, b) => (b ? ((100 * a) / b).toFixed(3) + '%' : 'n/a');
const summary = [
  `files analysed: ${stats.files}  (owc-jsmod total ${mineTime} ms incl. process spawn + IO; oracles ${oracleTime} ms)`,
  `ESM: both lexed OK: ${stats.esmBothOk}; full agreement (imports+hasModuleSyntax+import.meta): ${stats.esmAgree} (${pct(stats.esmAgree, stats.esmBothOk)})`,
  `     imports agree ${pct(stats.esmImportsAgree, stats.esmBothOk)}, hasModuleSyntax agree ${pct(stats.esmHmsAgree, stats.esmBothOk)}, import.meta agree ${pct(stats.esmMetaAgree, stats.esmBothOk)}`,
  `     among files the oracle says are ESM: ${stats.esmModuleAgree}/${stats.esmModuleFiles} (${pct(stats.esmModuleAgree, stats.esmModuleFiles)})`,
  `     mine error/oracle ok: ${stats.esmMineErrOracleOk}; oracle error/mine ok: ${stats.esmOracleErrMineOk}; both error: ${stats.esmBothErr}`,
  `CJS (vs cjs-module-lexer lexer.js): exact (ordered) ${stats.cjsAgree}/${stats.files} (${pct(stats.cjsAgree, stats.files)}), as sets ${pct(stats.cjsSetAgree, stats.files)}`,
  `     files with non-empty oracle result: ${stats.cjsNonEmptyAgree}/${stats.cjsNonEmpty} agree (${pct(stats.cjsNonEmptyAgree, stats.cjsNonEmpty)})`,
  cjsWasm ? `     vs wasm build (what Node uses): ${pct(stats.cjsWasmAgree, stats.files)}` : '',
];

if (rewriteCheck) {
  const dir = '/tmp/jsmod-rewrite-check';
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const rr = spawnSync(bin, ['rewrite-batch', dir], { input: files.join('\n'), maxBuffer: 1 << 30, encoding: 'utf8' });
  if (rr.status !== 0) console.error('rewrite-batch failed', rr.stderr);
  const st = { esmCand: 0, esmOk: 0, esmMissing: 0, esmChanged: 0, cjsCand: 0, cjsOk: 0, cjsChanged: 0 };
  const lines = (s) => s.split(/\r\n|\r|\n|\u2028|\u2029/).length;
  const wrap = (s) => `(function (exports, require, module, __filename, __dirname) {${s}\n})`;
  files.forEach((f, i) => {
    const src = readFileSync(f, 'utf8');
    let isModule = false;
    try {
      new vm.SourceTextModule(src);
      isModule = true;
    } catch {}
    if (isModule) {
      st.esmCand++;
      let out = null;
      try {
        out = readFileSync(join(dir, `${i}.esm.mjs`), 'utf8');
      } catch {
        st.esmMissing++;
        if (report.length < maxReport * 2) report.push(`REWRITE-ESM lex error on valid module: ${f}`);
      }
      if (out !== null) {
        try {
          new vm.SourceTextModule(out);
          if (lines(out) !== lines(src)) throw new Error('line count changed');
          st.esmOk++;
          if (out !== src) st.esmChanged++;
        } catch (e) {
          if (report.length < maxReport * 2) report.push(`REWRITE-ESM BROKEN ${f}: ${e.message}`);
        }
      }
    }
    let isScript = false;
    try {
      new vm.Script(wrap(src.startsWith('#!') ? '//' + src.slice(2) : src));
      isScript = true;
    } catch {}
    if (!isScript) return;
    {
      st.cjsCand++;
      const out = readFileSync(join(dir, `${i}.cjs.js`), 'utf8');
      try {
        new vm.Script(wrap(out));
        if (lines(out) !== lines(src)) throw new Error('line count changed');
        st.cjsOk++;
        if (out !== src) st.cjsChanged++;
      } catch (e) {
        if (report.length < maxReport * 2) report.push(`REWRITE-CJS BROKEN ${f}: ${e.message}`);
      }
    }
  });
  summary.push(
    `REWRITE: valid ES modules ${st.esmCand}: rewritten output parses as module with same line count: ${st.esmOk} (${pct(st.esmOk, st.esmCand)}); lex errors: ${st.esmMissing}; files actually modified: ${st.esmChanged}`,
    `         valid CJS scripts ${st.cjsCand}: rewrite_cjs output compiles in wrapper with same line count: ${st.cjsOk} (${pct(st.cjsOk, st.cjsCand)}); files actually modified: ${st.cjsChanged}`,
  );
}

const text = summary.filter(Boolean).join('\n');
console.log(text);
writeFileSync(reportPath, text + '\n\n' + report.join('\n') + '\n');
console.log(`details: ${reportPath}`);

if (assertPct !== null) {
  const min = Number(assertPct);
  const esmPct = (100 * stats.esmAgree) / Math.max(1, stats.files);
  const cjsPct = (100 * stats.cjsAgree) / Math.max(1, stats.files);
  if (esmPct < min || cjsPct < min) {
    console.error(`agreement below ${min}%: esm ${esmPct.toFixed(3)}%, cjs ${cjsPct.toFixed(3)}%`);
    process.exit(1);
  }
}
