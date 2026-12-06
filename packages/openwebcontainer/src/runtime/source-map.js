// `module.SourceMap` (Node's source map v3 consumer): decodes `mappings` and looks up entries.
// Mirrors lib/internal/source_map/source_map.js: 0-based findEntry(), 1-based findOrigin(),
// index maps (`sections`) are flattened.

const B64 = new Map([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((c, i) => [c, i]));

function decodeVLQ(s, pos) {
  let result = 0;
  let shift = 0;
  let digit;
  do {
    digit = B64.get(s[pos.i++]);
    if (digit === undefined) throw new Error('Invalid VLQ in source map mappings');
    result += (digit & 31) << shift;
    shift += 5;
  } while (digit & 32);
  return result & 1 ? -(result >>> 1) : result >>> 1;
}

function parseMappings(map, lineOffset, columnOffset, out) {
  const root = map.sourceRoot || '';
  const sources = (map.sources || []).map((s) => (s == null ? s : root && !/^[a-z][a-z0-9+.-]*:|^\//i.test(s) ? root.replace(/\/?$/, '/') + s : s));
  const names = map.names || [];
  const s = map.mappings || '';
  const pos = { i: 0 };
  let line = 0;
  let col = 0;
  let src = 0;
  let srcLine = 0;
  let srcCol = 0;
  let name = 0;
  while (pos.i < s.length) {
    const c = s[pos.i];
    if (c === ';') {
      line++;
      col = 0;
      pos.i++;
      continue;
    }
    if (c === ',') {
      pos.i++;
      continue;
    }
    col += decodeVLQ(s, pos);
    const seg = [line + lineOffset, line === 0 ? col + columnOffset : col];
    if (pos.i < s.length && s[pos.i] !== ',' && s[pos.i] !== ';') {
      src += decodeVLQ(s, pos);
      srcLine += decodeVLQ(s, pos);
      srcCol += decodeVLQ(s, pos);
      seg.push(sources[src], srcLine, srcCol);
      if (pos.i < s.length && s[pos.i] !== ',' && s[pos.i] !== ';') {
        name += decodeVLQ(s, pos);
        seg.push(names[name]);
      }
    }
    out.push(seg);
  }
}

export class SourceMap {
  #payload;
  #lineLengths;
  #mappings = [];

  constructor(payload, { lineLengths } = {}) {
    if (payload === null || typeof payload !== 'object') {
      const e = new TypeError(`The "payload" argument must be of type object.`);
      e.code = 'ERR_INVALID_ARG_TYPE';
      throw e;
    }
    this.#payload = structuredClone(payload);
    this.#lineLengths = lineLengths;
    if (Array.isArray(payload.sections)) {
      for (const { offset, map } of payload.sections) parseMappings(map, offset?.line ?? 0, offset?.column ?? 0, this.#mappings);
    } else {
      parseMappings(payload, 0, 0, this.#mappings);
    }
    this.#mappings.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }

  get payload() {
    return this.#payload;
  }

  get lineLengths() {
    return this.#lineLengths;
  }

  /** 0-based generated position -> the closest mapping at or before it, or {}. */
  findEntry(lineOffset, columnOffset) {
    const m = this.#mappings;
    let lo = 0;
    let hi = m.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = m[mid];
      if (e[0] < lineOffset || (e[0] === lineOffset && e[1] <= columnOffset)) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const e = m[found];
    if (!e || e.length < 5) return {};
    return { generatedLine: e[0], generatedColumn: e[1], originalSource: e[2], originalLine: e[3], originalColumn: e[4], name: e[5] };
  }

  /** 1-based generated position -> 1-based original position, or {}. */
  findOrigin(lineNumber, columnNumber) {
    const r = this.findEntry(lineNumber - 1, columnNumber - 1);
    if (!('originalSource' in r)) return {};
    return {
      name: r.name,
      fileName: r.originalSource,
      lineNumber: r.originalLine + 1 + (lineNumber - 1 - r.generatedLine),
      columnNumber: r.originalColumn + 1 + (columnNumber - 1 - r.generatedColumn),
    };
  }
}
