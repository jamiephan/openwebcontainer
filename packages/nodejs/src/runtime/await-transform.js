// Load-time transform that makes AsyncLocalStorage context survive `await`
// (see async-context.js for the runtime half):
//
//   await X                 ->  __owc_r(__owc_c(), await __owc_w(X))
//   for await (A of B) S    ->  { const __owc_fN = __owc_c(); try { for await (A of B) { __owc_s(__owc_fN); S } }
//                                 finally { __owc_s(__owc_fN); } }
//
// Only text is inserted (never newlines), so line numbers and stack traces are unchanged.
import { Parser } from 'acorn';

const PREFIX = '__owc_r(__owc_c(), await __owc_w(';

/** Edits for one AwaitExpression: replace the `await` keyword, close both calls at the end. */
export function awaitEdits(node, edits) {
  edits.push([node.start, node.start + 5, PREFIX, 0]);
  // Inner awaits end at or before outer ones; at the same position the inner one must close first.
  edits.push([node.end, node.end, '))', -node.start]);
}

let loopIds = 0;
/** Edits for a `for await` loop (or the labelled statement wrapping it). */
export function forAwaitEdits(stmt, loop, edits) {
  const id = `__owc_f${loopIds++}`;
  edits.push([stmt.start, stmt.start, `{ const ${id} = __owc_c(); try { `, 1]);
  edits.push([stmt.end, stmt.end, ` } finally { __owc_s(${id}); } }`, -stmt.start - 0.5]);
  const body = loop.body;
  if (body.type === 'BlockStatement') edits.push([body.start + 1, body.start + 1, ` __owc_s(${id});`, 2]);
  else {
    edits.push([body.start, body.start, `{ __owc_s(${id}); `, 2]);
    edits.push([body.end, body.end, ' }', -body.start]);
  }
}

/** Apply [start, end, text, rank] edits to `source` (non-overlapping; inserts ordered by rank). */
export function applyEdits(source, edits) {
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[3] ?? 0) - (b[3] ?? 0));
  let out = '';
  let pos = 0;
  for (const [s, e, r] of edits) {
    if (s < pos) continue; // inside a replaced range
    out += source.slice(pos, s) + r;
    pos = e;
  }
  return out + source.slice(pos);
}

/** Collect await / for-await edits for a whole AST (used for CommonJS). */
function collect(node, edits, labelled) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) collect(n, edits);
    return;
  }
  if (typeof node.type !== 'string') return;
  if (node.type === 'AwaitExpression') awaitEdits(node, edits);
  else if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'eval') {
    // webpack's eval devtools put module code in eval("...") strings (Next.js dev server chunks).
    const arg = node.arguments[0];
    if (arg && arg.type === 'Literal' && typeof arg.value === 'string' && arg.value.includes('await')) {
      const inner = transformScript(arg.value, false);
      if (inner !== arg.value) edits.push([arg.start, arg.end, JSON.stringify(inner), 0]);
      return;
    }
  }
  else if (node.type === 'LabeledStatement') {
    let inner = node.body;
    while (inner.type === 'LabeledStatement') inner = inner.body;
    if (inner.type === 'ForOfStatement' && inner.await && !labelled) {
      forAwaitEdits(node, inner, edits);
      collect(node.body, edits, true);
      return;
    }
  } else if (node.type === 'ForOfStatement' && node.await && !labelled) forAwaitEdits(node, node, edits);
  for (const k in node) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (v && typeof v === 'object') collect(v, edits, k === 'body' && node.type === 'LabeledStatement' ? labelled : false);
  }
}

/**
 * Transform CommonJS source (a function body: `return` and `await`-as-identifier are allowed).
 * Returns the source unchanged when there is nothing to do or it cannot be parsed.
 */
export function transformCjsAwaits(source) {
  return transformScript(source, true);
}

function transformScript(source, functionBody) {
  if (!source.includes('await')) return source;
  let ast;
  try {
    ast = Parser.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: functionBody, allowHashBang: true });
  } catch {
    return source; // let V8 report real syntax errors
  }
  const edits = [];
  collect(ast, edits);
  return edits.length ? applyEdits(source, edits) : source;
}
