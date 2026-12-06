// fs.glob / fs.globSync / fsPromises.glob (stable in Node 24+). Patterns follow Node's (minimatch)
// semantics for the common syntax: `*`, `?`, `[...]`, `{a,b}` (nested), `**` (any depth, also
// zero). Like minimatch's default, `*`/`**` do not match names starting with a dot.
//
// The walker gets its directory reader injected so this module stays free of runtime imports.

/** Expand `{a,b}` alternatives (nested, `\`-escaped braces left alone). */
function expandBraces(p) {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '{') {
      if (depth++ === 0) start = i;
    } else if (c === '}' && depth > 0 && --depth === 0) {
      const body = p.slice(start + 1, i);
      const parts = [];
      let d = 0;
      let last = 0;
      for (let j = 0; j < body.length; j++) {
        if (body[j] === '\\') j++;
        else if (body[j] === '{') d++;
        else if (body[j] === '}') d--;
        else if (body[j] === ',' && d === 0) {
          parts.push(body.slice(last, j));
          last = j + 1;
        }
      }
      parts.push(body.slice(last));
      if (parts.length < 2) continue; // `{x}` is literal
      const pre = p.slice(0, start);
      const post = p.slice(i + 1);
      return parts.flatMap((part) => expandBraces(pre + part + post));
    }
  }
  return [p];
}

/** One path segment → RegExp (null when the segment is a literal name). */
function segmentRegExp(seg) {
  if (!/[*?[\\]/.test(seg)) return null;
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '\\' && i + 1 < seg.length) re += seg[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    else if (c === '*') {
      while (seg[i + 1] === '*') i++;
      re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = seg.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else {
        let cls = seg.slice(i + 1, end);
        if (cls[0] === '!') cls = '^' + cls.slice(1);
        re += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  const dotOk = seg.startsWith('.');
  return { re: new RegExp(`^${re}$`), dotOk };
}

function compile(pattern) {
  const abs = pattern.startsWith('/');
  const segs = pattern.split('/').filter((s, i) => s !== '' || i === 0).filter((s) => s !== '');
  return { abs, segs: segs.map((s) => (s === '**' ? '**' : { raw: s, m: segmentRegExp(s) })) };
}

function matchSeg(seg, name) {
  if (!seg.m) return seg.raw === name;
  if (name.startsWith('.') && !seg.m.dotOk) return false;
  return seg.m.re.test(name);
}

function normalize(p) {
  const abs = p.startsWith('/');
  const out = [];
  for (const s of p.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!abs) out.push('..');
    } else out.push(s);
  }
  return (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.');
}

/**
 * @param {(dir: string) => Array<[string, number]>|null} readdir entries as [name, type] (2 = dir)
 * @param {string|string[]} pattern
 * @param {{cwd?: string, exclude?: Function|string[], withFileTypes?: boolean}} options
 * @param {string} processCwd
 * @param {(name: string, type: number, dir: string) => object} makeDirent
 */
export function globWalk(readdir, pattern, options, processCwd, makeDirent) {
  const patterns = (Array.isArray(pattern) ? pattern : [pattern]).flatMap(expandBraces);
  let cwd = options?.cwd ?? processCwd;
  if (cwd instanceof URL) cwd = decodeURIComponent(cwd.pathname);
  cwd = String(cwd);
  if (!cwd.startsWith('/')) cwd = normalize(processCwd + '/' + cwd);
  const withFileTypes = !!options?.withFileTypes;
  const exclude = options?.exclude;
  const excludeRes = Array.isArray(exclude) ? exclude.flatMap(expandBraces).map(compile) : [];
  const cache = new Map();
  const list = (dir) => {
    if (!cache.has(dir)) cache.set(dir, readdir(dir) || []);
    return cache.get(dir);
  };
  const toAbs = (rel, abs) => (abs ? rel : normalize(cwd + '/' + rel));
  const results = new Map(); // key -> value (insertion ordered, deduplicated)

  const excluded = (rel, name, type, dir) => {
    if (typeof exclude === 'function') return !!exclude(withFileTypes ? makeDirent(name, type, dir) : rel);
    return excludeRes.some((c) => matchPath(c, rel));
  };

  const emit = (rel, abs, type) => {
    const p = normalize(rel);
    if (results.has(p)) return;
    const name = p === '/' || p === '.' ? p : p.slice(p.lastIndexOf('/') + 1);
    const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) || '/' : '.';
    if (excluded(p, name, type, parent)) return;
    results.set(p, withFileTypes ? makeDirent(name, type, parent) : p);
  };

  for (const pat of patterns) {
    const { abs, segs } = compile(pat);
    // Walk: (index into segs, relative path so far, its type)
    const walk = (i, rel, type) => {
      if (i === segs.length) {
        emit(rel || '.', abs, type);
        return;
      }
      const seg = segs[i];
      const dirAbs = toAbs(rel || (abs ? '/' : '.'), abs);
      if (seg === '**') {
        walk(i + 1, rel, type); // zero directories
        if (type !== 2) return;
        for (const [name, t] of list(dirAbs)) {
          if (name.startsWith('.')) continue;
          const next = rel ? (rel === '/' ? '/' + name : rel + '/' + name) : abs ? '/' + name : name;
          if (t === 2) {
            // An excluded directory prunes its subtree.
            if (excludeRes.length && excludeRes.some((c) => matchPath(c, normalize(next)))) continue;
            walk(i, next, t);
          } else if (i + 1 === segs.length) emit(next, abs, t);
        }
        return;
      }
      if (type !== 2) return;
      if (seg.raw === '.' || seg.raw === '..') {
        walk(i + 1, rel ? rel + '/' + seg.raw : abs ? '/' + seg.raw : seg.raw, 2);
        return;
      }
      for (const [name, t] of list(dirAbs)) {
        if (!matchSeg(seg, name)) continue;
        const next = rel ? (rel === '/' ? '/' + name : rel + '/' + name) : abs ? '/' + name : name;
        walk(i + 1, next, t);
      }
    };
    walk(0, abs ? '/' : '', 2);
  }
  return [...results.values()];
}

function matchPath(compiled, path) {
  const parts = path.split('/').filter(Boolean);
  const segs = compiled.segs;
  const rec = (i, j) => {
    if (i === segs.length) return j === parts.length;
    if (segs[i] === '**') {
      for (let k = j; k <= parts.length; k++) if (rec(i + 1, k)) return true;
      return false;
    }
    return j < parts.length && matchSeg(segs[i], parts[j]) && rec(i + 1, j + 1);
  };
  return rec(0, 0);
}
