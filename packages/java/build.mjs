import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { buildClasslib } from './scripts/classlib.mjs';
import { fixCompiler } from './scripts/compiler-fixes.mjs';

export default async function build({ pkg, dist, common }) {
  const src = path.join(pkg, 'src');
  const vendor = path.join(pkg, 'vendor');
  const { sdk, runtime } = await buildClasslib({ vendor, src });
  writeFileSync(path.join(dist, 'compile-classlib.bin'), sdk);
  writeFileSync(path.join(dist, 'runtime-classlib.bin'), runtime);
  const compiler = fixCompiler(readFileSync(path.join(vendor, 'compiler.wasm')));
  writeFileSync(path.join(dist, 'compiler.wasm'), compiler);
  cpSync(path.join(vendor, 'deobfuscator.wasm'), path.join(dist, 'deobfuscator.wasm'));
  cpSync(path.join(vendor, 'licenses'), path.join(dist, 'licenses'), { recursive: true });

  // Programs compiled by one build must not be taken from the cache of another.
  const id = createHash('sha256').update(sdk).update(runtime).update(compiler);
  await esbuild.build({
    ...common,
    entryPoints: [path.join(src, 'launcher.js')],
    outfile: path.join(dist, 'launcher.js'),
    format: 'cjs',
    external: ['node:*', 'owc:host'],
    define: { ...common.define, BUILD_ID: JSON.stringify(id.digest('hex').slice(0, 16)) },
  });
  await esbuild.build({ ...common, entryPoints: [path.join(src, 'index.js')], outfile: path.join(dist, 'index.js'), format: 'esm', bundle: false });
  cpSync(path.join(src, 'index.d.ts'), path.join(dist, 'index.d.ts'));
}
