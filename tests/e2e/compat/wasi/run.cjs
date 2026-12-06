// Runs prog.wasm (see prog.rs) under node:wasi, then checks the WASI class' own API surface.
const fs = require('node:fs');
const { WASI } = require('node:wasi');

fs.rmSync('data', { recursive: true, force: true });
fs.mkdirSync('data');
fs.writeFileSync('secret.txt', 'top secret');
const bytes = Buffer.from(fs.readFileSync('prog.wasm.b64', 'utf8'), 'base64');
const mod = new WebAssembly.Module(bytes);

const wasi = new WASI({ version: 'preview1', args: ['prog', 'one', 'two'], env: { WASI_TEST: 'yes' }, preopens: { '/sandbox': './data' } });
console.log('import keys:', Object.keys(wasi.getImportObject()));
console.log('import count:', Object.keys(wasi.wasiImport).length >= 45);
const instance = new WebAssembly.Instance(mod, wasi.getImportObject());
const code = wasi.start(instance);
console.log('exit code:', code);
console.log('left behind:', fs.readdirSync('data/out').sort(), fs.readdirSync('data/out/nested'));
console.log('file:', JSON.stringify(fs.readFileSync('data/out/a.txt', 'utf8')));

const err = (fn) => {
  try {
    fn();
    return 'no error';
  } catch (e) {
    return `${e.name} ${e.code}`;
  }
};
console.log('start twice:', err(() => wasi.start(instance)));
console.log('no version:', err(() => new WASI({})));
console.log('bad version:', err(() => new WASI({ version: 'preview9' })));
console.log('bad args:', err(() => new WASI({ version: 'preview1', args: 'x' })));
const w2 = new WASI({ version: 'unstable' });
console.log('unstable keys:', Object.keys(w2.getImportObject()));
console.log('initialize without memory:', err(() => w2.initialize({ exports: {} })));
console.log('start without _start:', err(() => new WASI({ version: 'preview1' }).start({ exports: { memory: new WebAssembly.Memory({ initial: 1 }) } })));
let initialized = false;
new WASI({ version: 'preview1' }).initialize({ exports: { memory: new WebAssembly.Memory({ initial: 1 }), _initialize: () => (initialized = true) } });
console.log('initialize calls _initialize:', initialized);
