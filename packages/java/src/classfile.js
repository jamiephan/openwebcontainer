// The little of the class file format (JVMS chapter 4) this package needs: names in the constant
// pool, members, and a way to rename and extend classes. Used by the build and by the launcher.
const enc = new TextEncoder();
const dec = new TextDecoder();

const ACC_PUBLIC = 0x0001;
const ACC_STATIC = 0x0008;
const ACC_MODULE = 0x8000;
const UTF8 = 1;
const CLASS = 7;
/** Size of each constant's data, by tag. */
const SIZES = { 3: 4, 4: 4, 5: 8, 6: 8, 7: 2, 8: 2, 9: 4, 10: 4, 11: 4, 12: 4, 15: 3, 16: 2, 17: 4, 18: 4, 19: 2, 20: 2 };

const u2 = (b, p) => (b[p] << 8) | b[p + 1];
const u4 = (b, p) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
const p2 = (n) => [(n >> 8) & 255, n & 255];
const p4 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** `{ pool, end }`: constants by index as `{ tag, start, end, text? }`, and where the pool ends. */
function readPool(b) {
  if (b.length < 10 || u4(b, 0) !== 0xcafebabe) throw new Error('not a class file');
  const pool = [null];
  let p = 10;
  for (let i = 1, n = u2(b, 8); i < n; i++) {
    const tag = b[p];
    const start = p + 1;
    if (tag === UTF8) {
      p = start + 2 + u2(b, start);
      pool[i] = { tag, start, end: p, text: dec.decode(b.subarray(start + 2, p)) };
    } else {
      p = start + SIZES[tag];
      pool[i] = { tag, start, end: p };
      if (tag === 5 || tag === 6) pool[++i] = null; // long and double take two slots
    }
  }
  return { pool, end: p };
}

/** Name, superclass, methods and referenced classes of a class; names as in `java/util/Map`. */
export function parseClass(b) {
  const { pool, end } = readPool(b);
  const className = (i) => (i ? pool[u2(b, pool[i].start)].text : null);
  let p = end + 6;
  const interfaces = [];
  for (let n = u2(b, p); n > 0; n--) interfaces.push(className(u2(b, (p += 2))));
  p += 2;
  const members = () => {
    const list = [];
    let n = u2(b, p);
    for (p += 2; n > 0; n--) {
      list.push({ access: u2(b, p), name: pool[u2(b, p + 2)].text, desc: pool[u2(b, p + 4)].text });
      let attrs = u2(b, p + 6);
      for (p += 8; attrs > 0; attrs--) p += 6 + u4(b, p + 2);
    }
    return list;
  };
  members();
  const methods = members();
  return {
    major: u2(b, 6),
    access: u2(b, end),
    name: className(u2(b, end + 2)),
    superName: className(u2(b, end + 4)),
    interfaces,
    methods,
    methodsEnd: p,
    refs: pool.filter((c) => c?.tag === CLASS).map((c) => pool[u2(b, c.start)].text),
  };
}

/**
 * How `java` has to call a class: 'static-args', 'static', 'instance-args', 'instance', or null
 * without a main method. The order is the one of the launch protocol (JLS 12.1.4).
 */
export function mainKind({ methods }) {
  const found = (desc) => methods.find((m) => m.name === 'main' && m.desc === desc && !(m.access & 2));
  const args = found('([Ljava/lang/String;)V');
  if (args) return args.access & ACC_STATIC ? 'static-args' : 'instance-args';
  const bare = found('()V');
  return bare ? (bare.access & ACC_STATIC ? 'static' : 'instance') : null;
}

/** Rewrite every string of the constant pool: names, descriptors and signatures. */
export function mapStrings(b, fn) {
  const { pool, end } = readPool(b);
  const parts = [b.subarray(0, 10)];
  for (const c of pool) {
    if (!c) continue;
    const text = c.tag === UTF8 ? fn(c.text) : null;
    if (text === null || text === c.text) {
      parts.push(b.subarray(c.start - 1, c.end));
    } else {
      const bytes = enc.encode(text);
      parts.push([UTF8, ...p2(bytes.length)], bytes);
    }
  }
  parts.push(b.subarray(end));
  return concat(parts);
}

/** Declare extra public static methods (`{ name, desc, signature? }`) for the compiler; they have no code. */
export function addStaticMethods(b, methods) {
  const { pool, end } = readPool(b);
  let next = u2(b, 8);
  const added = [];
  const utf8 = (text) => {
    const bytes = enc.encode(text);
    added.push([UTF8, ...p2(bytes.length)], bytes);
    return next++;
  };
  const signatureAttr = methods.some((m) => m.signature) ? utf8('Signature') : 0;
  const infos = methods.map((m) => [
    ...p2(ACC_PUBLIC | ACC_STATIC),
    ...p2(utf8(m.name)),
    ...p2(utf8(m.desc)),
    ...(m.signature ? [...p2(1), ...p2(signatureAttr), ...p4(2), ...p2(utf8(m.signature))] : p2(0)),
  ]);
  const { methods: existing, methodsEnd } = parseClass(b);
  const countAt = methodsCountOffset(b, end);
  return concat([
    b.subarray(0, 8), p2(next), b.subarray(10, end), ...added,
    b.subarray(end, countAt), p2(existing.length + methods.length), b.subarray(countAt + 2, methodsEnd), ...infos,
    b.subarray(methodsEnd),
  ]);
}

function methodsCountOffset(b, end) {
  let p = end + 6;
  p += 2 + 2 * u2(b, p);
  let n = u2(b, p);
  for (p += 2; n > 0; n--) {
    let attrs = u2(b, p + 6);
    for (p += 8; attrs > 0; attrs--) p += 6 + u4(b, p + 2);
  }
  return p;
}

/** A module-info.class for an open module that exports `packages`. */
export function moduleInfo(name, packages, major = 65) {
  const consts = [];
  const add = (...bytes) => consts.push(bytes);
  const utf8 = (s) => (add(UTF8, ...p2(s.length), ...enc.encode(s)), consts.length);
  const ref = (tag, s) => {
    const i = utf8(s);
    add(tag, ...p2(i));
    return consts.length;
  };
  const self = ref(CLASS, 'module-info');
  const module = ref(19, name);
  const attr = utf8('Module');
  const exported = packages.map((p) => ref(20, p));
  const body = [
    ...p2(module), ...p2(0x20 /* open */), ...p2(0), ...p2(0),
    ...p2(exported.length), ...exported.flatMap((i) => [...p2(i), ...p2(0), ...p2(0)]),
    ...p2(0), ...p2(0), ...p2(0),
  ];
  return Uint8Array.from([
    ...p4(0xcafebabe), ...p2(0), ...p2(major), ...p2(consts.length + 1), ...consts.flat(),
    ...p2(ACC_MODULE), ...p2(self), ...p2(0), ...p2(0), ...p2(0), ...p2(0),
    ...p2(1), ...p2(attr), ...p4(body.length), ...body,
  ]);
}
