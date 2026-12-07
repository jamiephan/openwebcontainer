// Mounted into the container as build.mjs: esbuild's JavaScript API, run with `node build.mjs`.
// npm installs esbuild-wasm in place of esbuild's native binary, so the same code works here.
import * as esbuild from 'esbuild';

const result = await esbuild.build({
  entryPoints: ['src/app.js'],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/app.js',
  define: { __ESBUILD_VERSION__: JSON.stringify(esbuild.version) },
  metafile: true,
});
console.log(await esbuild.analyzeMetafile(result.metafile));
