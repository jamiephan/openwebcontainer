// require(esm) — Node 22 semantics for loading an ES module synchronously from CommonJS.
//
// Browsers can only load ES modules asynchronously, so an ES module reached through require()
// is transformed into a function and evaluated synchronously:
//   * static imports are hoisted and loaded synchronously (ESM `import` resolution conditions);
//   * import bindings stay LIVE: every unshadowed reference to an imported name is rewritten to
//     a property read on the dependency's namespace (`a` -> `__owc_i0.a`), so cycles and
//     `export let` mutations behave like real ESM;
//   * exports become getters on a module namespace object, defined before the body runs;
//   * `import.meta` and dynamic `import()` are rewritten; line numbers are preserved.
// Like Node: modules with top-level await throw ERR_REQUIRE_ASYNC_MODULE, the result is the
// namespace object (plus `__esModule: true` when there is a default export), and an export named
// "module.exports" is returned instead of the namespace.
//
// Limitation: a module loaded both via require() and via import() gets two instances.
import { Parser } from 'acorn';
import { awaitEdits, forAwaitEdits, applyEdits } from './await-transform.js';

/** Parse an ES module. */
function parse(source) {
  return Parser.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, ranges: false });
}

// ------------------------------------------------------------------ AST helpers

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

/** Names bound by a pattern (`a`, `{ b, c: d }`, `[e, ...f]`, `g = 1`). */
function patternNames(p, out = []) {
  if (!p) return out;
  switch (p.type) {
    case 'Identifier':
      out.push(p.name);
      break;
    case 'ObjectPattern':
      for (const prop of p.properties) patternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
      break;
    case 'ArrayPattern':
      for (const el of p.elements) patternNames(el, out);
      break;
    case 'RestElement':
      patternNames(p.argument, out);
      break;
    case 'AssignmentPattern':
      patternNames(p.left, out);
      break;
  }
  return out;
}

/** `var` names declared anywhere in a function body (not in nested functions). */
function collectVars(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) collectVars(n, out);
    return out;
  }
  if (FUNCTION_TYPES.has(node.type) || node.type === 'ClassBody') return out;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const d of node.declarations) patternNames(d.id, out);
  }
  for (const k in node) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (v && typeof v === 'object') collectVars(v, out);
  }
  return out;
}

/** Lexical declarations directly in a block / program body. */
function blockNames(stmts, out) {
  for (const s of stmts) {
    const d = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? s.declaration : s;
    if (!d) continue;
    if (d.type === 'VariableDeclaration' && d.kind !== 'var') for (const x of d.declarations) patternNames(x.id, out);
    else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) out.push(d.id.name);
  }
  return out;
}

const exportName = (n) => (n.type === 'Identifier' ? n.name : n.value);

/** Whether the module uses top-level await (outside any function). */
function hasTopLevelAwait(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasTopLevelAwait);
  if (FUNCTION_TYPES.has(node.type)) return false;
  if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) return true;
  for (const k in node) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (v && typeof v === 'object' && hasTopLevelAwait(v)) return true;
  }
  return false;
}

// ------------------------------------------------------------------ transform

/**
 * Transform ES module source into `(function (__owc_ns, __owc_dep, __owc_import, __owc_meta,
 * __owc_filename, __owc_dirname) { ... })`. Returns { code, hasDefault } or throws ERR_REQUIRE_ASYNC_MODULE.
 */
export function transformEsm(source, filename) {
  const ast = parse(source);
  if (hasTopLevelAwait(ast.body)) {
    const e = new Error(`require() cannot be used on an ESM graph with top-level await. Use import() instead. To see where the top-level await comes from, use --experimental-print-required-tla.\n  From ${filename}`);
    e.code = 'ERR_REQUIRE_ASYNC_MODULE';
    throw e;
  }

  const edits = []; // [start, end, replacement]
  const blank = (start, end) => edits.push([start, end, source.slice(start, end).replace(/[^\n]/g, ' ')]);
  const deps = []; // { spec, attrs, id }
  const depIndex = new Map();
  const dep = (spec, attrs) => {
    const key = spec + '\0' + (attrs || '');
    if (!depIndex.has(key)) {
      depIndex.set(key, deps.length);
      deps.push({ spec, attrs, id: `__owc_i${deps.length}` });
    }
    return deps[depIndex.get(key)].id;
  };
  const importBindings = new Map(); // local name -> member expression
  const localExports = []; // [exported, localExpr]
  const reexports = []; // [exported, depId, importedName | '*']
  const stars = []; // depId
  let hasDefault = false;

  const attrsOf = (node) => {
    const a = node.attributes || node.assertions;
    if (!a || !a.length) return '';
    return JSON.stringify(Object.fromEntries(a.map((x) => [exportName(x.key), x.value.value])));
  };

  for (const s of ast.body) {
    switch (s.type) {
      case 'ImportDeclaration': {
        const id = dep(s.source.value, attrsOf(s));
        for (const sp of s.specifiers) {
          if (sp.type === 'ImportDefaultSpecifier') importBindings.set(sp.local.name, `${id}.default`);
          else if (sp.type === 'ImportNamespaceSpecifier') importBindings.set(sp.local.name, id);
          else {
            const name = exportName(sp.imported);
            importBindings.set(sp.local.name, /^[A-Za-z_$][\w$]*$/.test(name) ? `${id}.${name}` : `${id}[${JSON.stringify(name)}]`);
          }
        }
        blank(s.start, s.end);
        break;
      }
      case 'ExportNamedDeclaration': {
        if (s.declaration) {
          blank(s.start, s.declaration.start); // drop the `export` keyword
          const d = s.declaration;
          const names = d.type === 'VariableDeclaration' ? d.declarations.flatMap((x) => patternNames(x.id)) : [d.id.name];
          for (const n of names) localExports.push([n, n]);
        } else if (s.source) {
          const id = dep(s.source.value, attrsOf(s));
          for (const sp of s.specifiers) reexports.push([exportName(sp.exported), id, exportName(sp.local)]);
          blank(s.start, s.end);
        } else {
          for (const sp of s.specifiers) localExports.push([exportName(sp.exported), exportName(sp.local)]);
          blank(s.start, s.end);
        }
        break;
      }
      case 'ExportAllDeclaration': {
        const id = dep(s.source.value, attrsOf(s));
        if (s.exported) reexports.push([exportName(s.exported), id, '*']);
        else stars.push(id);
        blank(s.start, s.end);
        break;
      }
      case 'ExportDefaultDeclaration': {
        hasDefault = true;
        const d = s.declaration;
        const named = (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id;
        if (named) {
          blank(s.start, d.start);
          localExports.push(['default', d.id.name]);
        } else {
          // `export default <expr | anonymous fn/class>` -> `__owc_d = ...` (same width).
          const kw = source.slice(s.start, d.start);
          edits.push([s.start, d.start, '__owc_d = '.padEnd(kw.length, ' ')]);
          if (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') {
            // An anonymous declaration becomes an expression: terminate it.
            edits.push([s.end, s.end, ';']);
          }
          localExports.push(['default', '__owc_d']);
        }
        break;
      }
    }
  }
  if (localExports.some(([e]) => e === 'default') || reexports.some(([e]) => e === 'default')) hasDefault = true;

  // Rewrite references to import bindings (live bindings), import.meta and import().
  if (importBindings.size || /\b(import|await)\b/.test(source)) rewriteRefs(ast, importBindings, edits, source);

  // ---- assemble: all hoisted code goes on the first line so line numbers are preserved
  const pre = ['"use strict";', 'let __owc_d;'];
  const getter = (name, expr) => `__owc_def(__owc_ns, ${JSON.stringify(name)}, () => ${expr});`;
  pre.push('const __owc_def = (o, k, g) => Object.defineProperty(o, k, { enumerable: true, configurable: true, get: g });');
  for (const [exp, local] of localExports) pre.push(getter(exp, importBindings.get(local) || local));
  // Dependencies are loaded after our own getters exist, so cycles see a populated namespace.
  for (const d of deps) pre.push(`const ${d.id} = __owc_dep(${JSON.stringify(d.spec)}, ${d.attrs || 'undefined'});`);
  for (const [exp, id, name] of reexports) pre.push(getter(exp, name === '*' ? id : `${id}[${JSON.stringify(name)}]`));
  for (const id of stars) {
    pre.push(`for (const __k of Object.keys(${id})) if (__k !== 'default' && !Object.prototype.hasOwnProperty.call(__owc_ns, __k)) __owc_def(__owc_ns, __k, () => ${id}[__k]);`);
  }
  let body = applyEdits(source, edits);
  if (body.startsWith('#!')) body = '//' + body.slice(2);
  const code = `(function (__owc_ns, __owc_dep, __owc_import, __owc_meta, __owc_filename, __owc_dirname) {${pre.join(' ')}${body}\n})`;
  return { code, hasDefault };
}

/** Scope-aware rewrite of import-binding references, `import.meta` and `import()`. */
function rewriteRefs(ast, bindings, edits, source) {
  const scopes = [new Set()]; // shadowing declarations
  const labelledLoops = new Set(); // for-await loops wrapped at their label
  const shadowed = (name) => scopes.some((s) => s.has(name));
  const ref = (id) => {
    const m = bindings.get(id.name);
    if (m && !shadowed(id.name)) edits.push([id.start, id.end, m]);
  };
  const withScope = (names, fn) => {
    scopes.push(new Set(names));
    fn();
    scopes.pop();
  };

  const visitFunction = (fn) => {
    const names = [];
    if (fn.type === 'FunctionExpression' && fn.id) names.push(fn.id.name);
    for (const p of fn.params) patternNames(p, names);
    if (fn.type !== 'ArrowFunctionExpression') names.push('arguments');
    if (fn.body.type === 'BlockStatement') {
      collectVars(fn.body.body, names);
      blockNames(fn.body.body, names);
    }
    withScope(names, () => {
      for (const p of fn.params) visitPattern(p);
      if (fn.body.type === 'BlockStatement') for (const s of fn.body.body) visit(s);
      else visit(fn.body);
    });
  };
  // Patterns: binding identifiers are declarations; defaults and computed keys are expressions.
  const visitPattern = (p) => {
    if (!p) return;
    switch (p.type) {
      case 'Identifier':
        return;
      case 'ObjectPattern':
        for (const prop of p.properties) {
          if (prop.type === 'RestElement') visitPattern(prop.argument);
          else {
            if (prop.computed) visit(prop.key);
            visitPattern(prop.value);
          }
        }
        return;
      case 'ArrayPattern':
        for (const el of p.elements) visitPattern(el);
        return;
      case 'RestElement':
        return visitPattern(p.argument);
      case 'AssignmentPattern':
        visitPattern(p.left);
        return visit(p.right);
      default:
        return visit(p); // member expressions in assignment targets
    }
  };
  const visitClass = (c) => {
    if (c.superClass) visit(c.superClass);
    withScope(c.id ? [c.id.name] : [], () => {
      for (const m of c.body.body) {
        if (m.computed) visit(m.key);
        if (m.type === 'StaticBlock') withScope(blockNames(m.body, collectVars(m.body, [])), () => m.body.forEach(visit));
        else if (m.value) visit(m.value);
      }
    });
  };

  function visit(n) {
    if (!n || typeof n !== 'object') return;
    switch (n.type) {
      case 'Identifier':
        return ref(n);
      case 'MetaProperty':
        if (n.meta.name === 'import' && n.property.name === 'meta') edits.push([n.start, n.end, '__owc_meta ']);
        return;
      case 'AwaitExpression':
        awaitEdits(n, edits); // AsyncLocalStorage propagation (see async-context.js)
        return visit(n.argument);
      case 'ImportExpression': {
        // import(x, opts) -> __owc_import(__owc_filename, x)
        edits.push([n.start, n.source.start, '__owc_import(__owc_filename, ']);
        visit(n.source);
        if (n.options) visit(n.options);
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return visitFunction(n);
      case 'ClassDeclaration':
      case 'ClassExpression':
        return visitClass(n);
      case 'BlockStatement':
      case 'StaticBlock':
        return withScope(blockNames(n.body, []), () => n.body.forEach(visit));
      case 'Program':
        return withScope(blockNames(n.body, collectVars(n.body, [])), () => n.body.forEach(visit));
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        if (n.type === 'ForOfStatement' && n.await && !labelledLoops.has(n)) forAwaitEdits(n, n, edits);
        const init = n.init || n.left;
        const names = init && init.type === 'VariableDeclaration' && init.kind !== 'var' ? init.declarations.flatMap((d) => patternNames(d.id)) : [];
        return withScope(names, () => {
          for (const k of ['init', 'left', 'test', 'update', 'right', 'body']) if (n[k]) visit(n[k]);
        });
      }
      case 'CatchClause':
        return withScope(n.param ? patternNames(n.param) : [], () => {
          visitPattern(n.param);
          visit(n.body);
        });
      case 'SwitchStatement':
        visit(n.discriminant);
        return withScope(blockNames(n.cases.flatMap((c) => c.consequent), []), () => n.cases.forEach(visit));
      case 'VariableDeclarator':
        visitPattern(n.id);
        return visit(n.init);
      case 'MemberExpression':
        visit(n.object);
        if (n.computed) visit(n.property);
        return;
      case 'Property':
        if (n.computed) visit(n.key);
        if (n.shorthand && n.value.type === 'Identifier') {
          const m = bindings.get(n.value.name);
          if (m && !shadowed(n.value.name)) edits.push([n.start, n.end, `${n.key.name}: ${m}`]);
          return;
        }
        if (n.shorthand && n.value.type === 'AssignmentPattern') return visitPattern(n.value);
        return visit(n.value);
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (n.computed) visit(n.key);
        return visit(n.value);
      case 'LabeledStatement': {
        let inner = n.body;
        while (inner.type === 'LabeledStatement') inner = inner.body;
        if (inner.type === 'ForOfStatement' && inner.await && !labelledLoops.has(inner)) {
          labelledLoops.add(inner);
          forAwaitEdits(n, inner, edits);
        }
        return visit(n.body);
      }
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'AssignmentExpression':
        visitPattern(n.left);
        return visit(n.right);
      case 'ExportNamedDeclaration':
        return visit(n.declaration); // specifiers handled as getters
      case 'ExportDefaultDeclaration':
        return visit(n.declaration);
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        return;
      case 'TaggedTemplateExpression':
        visit(n.tag);
        return visit(n.quasi);
      default:
        for (const k in n) {
          if (k === 'type' || k === 'start' || k === 'end') continue;
          const v = n[k];
          if (Array.isArray(v)) v.forEach(visit);
          else if (v && typeof v === 'object' && typeof v.type === 'string') visit(v);
        }
    }
  }
  visit(ast);
  void source;
}
