import * as esbuild from 'esbuild';
import { copyFileSync } from 'node:fs';
import path from 'node:path';

export default async function build({ pkg, dist, root, common, gzip }) {
  const runtime = path.join(root, 'node_modules/@ruby/4.0-wasm-wasi/dist');

  await esbuild.build({
    ...common,
    entryPoints: [path.join(pkg, 'src/launcher.js')],
    outfile: path.join(dist, 'launcher.js'),
    format: 'cjs',
    external: ['owc:host', 'node:wasi', 'fs', 'path', 'child_process', 'tty'],
    loader: { '.rb': 'text' },
  });
  copyFileSync(path.join(pkg, 'src/index.js'), path.join(dist, 'index.js'));
  copyFileSync(path.join(pkg, 'src/index.d.ts'), path.join(dist, 'index.d.ts'));

  gzip(path.join(runtime, 'ruby+stdlib.wasm'), path.join(dist, 'ruby.wasm.gz'));
  // ruby.wasm's MIT licence, and the notices of CRuby and the libraries compiled into it.
  copyFileSync(path.join(runtime, 'LICENSE'), path.join(dist, 'LICENSE.ruby-wasm'));
  copyFileSync(path.join(runtime, 'NOTICE'), path.join(dist, 'NOTICE.ruby-wasm'));
}
