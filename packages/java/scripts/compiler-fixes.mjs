// TeaVM 0.17.0 miscompiles methods that suspend (sleep, read a socket, wait
// for a lock) after a conditional with an early exit: the exit lands in the
// wrong branch, so `if (n == 0) return 0; in.read(); return n;` returns 0.
// Upstream fixed it after the release, in CoroutineTransformation.java:
//   7d182718 preserve conditional exits when splitting coroutines
//   213f0a9d give a type to coroutine block that consumes stack values (#1393)
//   f4f1fef9 the same for the wrapper block of a conditional (#1380)
// There is no newer browser build, so the same changes are made to the
// compiled module. The last two entries are our own. Every edit keeps the length, so no section size changes.
// Drop this file when the vendored compiler is updated.
const FIXES = [
  {
    // splitConditional: the synthetic branch enters the else arm by name
    // (thenWrapper.getBody()), not through the conditional's own then block.
    before: '200efb02d00d08fb01eb0d220a23a30bfb05eb0d00200a2001fb02e00d0710ae14200a10f102',
    after: '200efb02d00d08fb01eb0d220a23a30bfb05eb0d00200a200efb02d00d0810ae14200a10f102',
  },
  // splitConditional: exits of the then arm leave the whole conditional.
  { before: '2013200efb05892203', after: '20132005fb05892203' },
  // processOptimizedConditional: the same.
  { before: '2010200dfb058a2203', after: '20102005fb058a2203' },
  // processOptimizedBlock and processOptimizedConditional: a block needs a
  // type if it has inputs, not if it has none (drops an i32.eqz).
  { before: '2015fb020500fb16ca0ffb02ca0f11141c450d010b2004', after: '2015fb020500fb16ca0ffb02ca0f11141c010d010b2004' },
  { before: '2006fb020500fb16ca0ffb02ca0f11141c450d010b2005', after: '2006fb020500fb16ca0ffb02ca0f11141c010d010b2005' },
  // TeaVMDiagnostic.getMessage: return the rendered message ("Method a.B.c()V
  // was not found") that it has just made, not its template ("Method {{m0}}").
  {
    before: '20002001fb02e320021044fb05a31c030b2000fb02a31c02fb02891a040b',
    after: '20002001fb02e320021044fb05a31c030b2000fb02a31c0301010101010b',
  },
  // TeaVM.build: go on when a class or method is missing (a return becomes a
  // nop). Each such place already throws NoClassDefFoundError or
  // NoSuchMethodError, so libraries with optional dependencies link, and fail
  // only where a JVM would: when the code is reached.
  {
    before: '200010f9194504402000fb02ec110310b04cfb17b801108b010d010b0f0b2000fb02ec11',
    after: '200010f9194504402000fb02ec110310b04cfb17b801108b010d010b010b2000fb02ec11',
  },
];

export function fixCompiler(wasm) {
  const out = Buffer.from(wasm);
  for (const { before, after } of FIXES) {
    const from = Buffer.from(before, 'hex');
    const to = Buffer.from(after, 'hex');
    const at = out.indexOf(from);
    if (at < 0 || out.indexOf(from, at + 1) >= 0 || from.length !== to.length) {
      throw new Error(`java: compiler.wasm is not the build that compiler-fixes.mjs was written for (${before})`);
    }
    to.copy(out, at);
  }
  if (!WebAssembly.validate(out)) throw new Error('java: the patched compiler.wasm is not valid');
  return out;
}
