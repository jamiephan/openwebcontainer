import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gunzipSync, gzipSync } from 'node:zlib';
import path from 'node:path';

const PHP = '8.5';
/** The patch release in the php-wasm 0.2.0 builds, reported by `php -S`. */
const PHP_VERSION = '8.5.2';
const VERSION = '0.2.0';

// The extensions php-wasm ships as separate packages (shared libraries), with their npm integrity.
const EXTENSIONS = {
  zlib: ['xV73p7V+oyQczF8b2igH3X9BlDODRcQgvZQ+LEioIsdDH3TrnBm3Wrwan8YVxN8tJJaLcMD9bnv36e9jpHjQ/g==', ['zlib'], ['libz']],
  libxml: ['AeLFoRIcgj3OveLNJUK//AswVMz+AYOVaPLDKye50Kfl07srIQgEDaroraNTlR1xs2mJQS69eyPxbpFK4x/AQg==', [], ['libxml2']],
  dom: ['hPqgOoh2ZxUO045bajTfLoX4UwEvfM2TiReVudYs/4S5tQEZ2MxjiJXGjlQV0boG96K0trq/ziyQq4ExHFRpOg==', ['dom'], []],
  xml: ['ONSgSZ5KSH9v/x12oe2PcyU+tM211hlF3P7Z55GkblhHIuoZ9Cy1X1vv+c+FkU4yau9P1kh/wMhu0bekHtnAVw==', ['xml'], []],
  simplexml: ['sef9rO0S0VtsjBI0S4i2Fxk/dcG+Svo3D/L4vPIwD6ONH/T3TJD4SloU2mjJrygB4d7syexudvyJk5Fa/+iB5w==', ['simplexml'], []],
  xmlreader: ['TX5OgbPKVSuHzhk+osdmyOPEEmItHMvAGg7/Ive9dXNhMLcmjhgTLiX/27J4KZ3Zz9snGtUv+ks9hNRi6/WiaQ==', ['xmlreader'], []],
  xmlwriter: ['0+JjFrGnTtwvooDmg0mt4WLIrnU7icgrvfuk9KK9ZT4iDJurbmaCpBfq6UpJKhGCEFI4UXPQcWICCY/Xuk2hQg==', ['xmlwriter'], []],
  mbstring: ['Gnr7JnL8gGotFX6PKNHdunJVCSu7MAz2EYypK0FNUB1wg6n3JihGIvu3SqdVLbS36i9q9OEax63asZvSTSXrCA==', ['mbstring'], ['libonig']],
  openssl: ['AYdeQ2XAre6weQ4xV7oV7unjcHGWUcev/KSAWmz/IkyGi4DiyfeJMgkMv1zZvj9rdDy4m56jtqST/P/1/Mp7QQ==', ['openssl'], ['libssl', 'libcrypto']],
  sqlite: ['80uTk7OfY6kE/+0aSjoHsx2UcxMlIlX9aATZsds4dm40Amx6QmuhszVK5xh1aEqREZYA2DIupmtW1e+D0nxz6Q==', ['sqlite', 'pdo-sqlite'], ['libsqlite3']],
  phar: ['qHcyIEE/O1AJxmzah2YNYg31kLx0ZdljvgBaRZ0pOB1cOxomq6cQOF0NIiIopFuTo1KwE+jJ5GdUgxXfdfDgmQ==', ['phar'], []],
  libzip: ['a+HmgH8GYXaGNIiocyHsbs+KhYqhT7HJsRGi8O/XXfLV7Ne7CArImktuGXT+fp0RqQEYYPxZH5i6LufVFP6e7w==', ['zip'], ['libzip']],
};

const COMPOSER = {
  url: 'https://getcomposer.org/download/2.11.4/composer.phar',
  integrity: 'sha256-Vk6O8cCfCNPjJEtlLmE3nuUVOo6gFN684EkKyfgeyN4=',
};

/** Download once into node_modules/.cache, refusing anything but the pinned bytes. */
async function download(root, url, integrity) {
  const [algorithm, expected] = integrity.split(/-(.*)/);
  const cache = path.join(root, 'node_modules/.cache/owc-php', url.split('/').pop());
  const matches = (bytes) => createHash(algorithm).update(bytes).digest('base64') === expected;
  if (existsSync(cache)) {
    const bytes = readFileSync(cache);
    if (matches(bytes)) return bytes;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!matches(bytes)) throw new Error(`integrity mismatch for ${url}`);
  mkdirSync(path.dirname(cache), { recursive: true });
  writeFileSync(cache, bytes);
  return bytes;
}

/** Files of an npm tarball: name (without `package/`) → contents. */
function untar(tgz) {
  const data = gunzipSync(tgz);
  const files = new Map();
  for (let at = 0; at + 512 <= data.length; ) {
    const name = data.toString('utf8', at, at + 100).replace(/\0.*/s, '');
    const size = parseInt(data.toString('utf8', at + 124, at + 136), 8) || 0;
    if (name) files.set(name.replace(/^package\//, ''), data.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** A reader for an extension package: from node_modules when installed, else the registry. */
async function extensionPackage(root, name, integrity) {
  const installed = path.join(root, 'node_modules', `php-wasm-${name}`);
  if (existsSync(installed)) return (file) => readFileSync(path.join(installed, file));
  const files = untar(await download(root, `https://registry.npmjs.org/php-wasm-${name}/-/php-wasm-${name}-${VERSION}.tgz`, `sha512-${integrity}`));
  return (file) => {
    if (!files.has(file)) throw new Error(`php-wasm-${name} has no ${file}`);
    return files.get(file);
  };
}

export default async function build({ pkg, dist, root, common, dev }) {
  const require = createRequire(path.join(pkg, 'package.json'));
  const esbuild = await import('esbuild');

  await esbuild.build({
    ...common,
    entryPoints: [path.join(pkg, 'src/launcher.js')],
    outfile: path.join(dist, 'launcher.js'),
    format: 'cjs',
    loader: { '.php': 'text' },
    // The container's Node modules.
    external: ['owc:host', 'fs', 'path', 'os', 'tty', 'http', 'child_process'],
    define: { ...common.define, 'process.env.OWC_PHP_VERSION': JSON.stringify(PHP_VERSION) },
  });

  for (const [sapi, name, variant] of [['cli', 'php-cli-wasm', 'cli-web'], ['cgi', 'php-cgi-wasm', 'cgi-worker']]) {
    const from = path.dirname(require.resolve(`${name}/package.json`));
    const source = readFileSync(path.join(from, `php${PHP}-${variant}.mjs`), 'utf8');
    const wasm = source.match(/[0-9a-f]{40}\.wasm/)[0];
    // Emscripten's glue as a CommonJS asset. Not minified or renamed: Asyncify goes by function
    // names. Its fetch() (libraries, and PHP's http:// wrapper) is the launcher's.
    // vrzno's http:// stream copies through a view that can be out of date (after the heap has grown,
    // large downloads in Composer then crash), and with an address that may read as negative.
    const read = 'Module.HEAPU8.set(target.buffer.slice(fpos,fpos+count),dest)';
    if (!source.includes(read)) throw new Error(`php${PHP}-${variant}.mjs no longer has the code to patch`);
    const patched = source.replace(read, 'new Uint8Array(wasmMemory.buffer).set(target.buffer.subarray(fpos,fpos+count),dest>>>0)');
    const { code } = await esbuild.transform(patched, {
      format: 'cjs',
      target: 'es2022',
      sourcemap: dev ? 'inline' : false,
      define: { fetch: '__owcFetch', 'import.meta.url': '"file:///usr/local/lib/owc/php.js"' },
    });
    writeFileSync(path.join(dist, `php-${sapi}.js`), code);
    writeFileSync(path.join(dist, `php-${sapi}.wasm.gz`), gzipSync(readFileSync(path.join(from, wasm)), { level: 9 }));
  }

  const libraries = [];
  for (const [name, [integrity, extensions, shared]] of Object.entries(EXTENSIONS)) {
    const read = await extensionPackage(root, name, integrity);
    for (const e of extensions) libraries.push([`php-${e}.so`, read(`php${PHP}-${e}.so`)]);
    for (const s of shared) libraries.push([`${s}.so`, read(`${s}.so`)]);
  }
  const index = {};
  let offset = 0;
  for (const [name, data] of libraries) {
    index[name] = [offset, data.length];
    offset += data.length;
  }
  const header = Buffer.from(JSON.stringify(index));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  writeFileSync(path.join(dist, 'extensions.bin.gz'), gzipSync(Buffer.concat([length, header, ...libraries.map(([, d]) => d)]), { level: 9 }));

  writeFileSync(path.join(dist, 'composer.phar'), await download(root, COMPOSER.url, COMPOSER.integrity));

  for (const file of ['index.js', 'index.d.ts']) cpSync(path.join(pkg, 'src', file), path.join(dist, file));
  cpSync(path.join(pkg, 'licenses'), path.join(dist, 'licenses'), { recursive: true });
  const runtime = path.dirname(require.resolve('php-cli-wasm/package.json'));
  cpSync(path.join(runtime, 'LICENSE'), path.join(dist, 'licenses/php-wasm-Apache-2.0.txt'));
  cpSync(path.join(runtime, 'NOTICE'), path.join(dist, 'licenses/php-wasm-NOTICE.txt'));
}
