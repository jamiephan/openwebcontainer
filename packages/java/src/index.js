const asset = {
  launcher: new URL('./launcher.js', import.meta.url).href,
  compiler: new URL('./compiler.wasm', import.meta.url).href,
  compileClasslib: new URL('./compile-classlib.bin', import.meta.url).href,
  runtimeClasslib: new URL('./runtime-classlib.bin', import.meta.url).href,
  deobfuscator: new URL('./deobfuscator.wasm', import.meta.url).href,
};

/** Java for OpenWebContainer: `boot({ languages: [java()] })`. Files are fetched on first use. */
export function java({
  launcherUrl = asset.launcher,
  compilerUrl = asset.compiler,
  compileClasslibUrl = asset.compileClasslib,
  runtimeClasslibUrl = asset.runtimeClasslib,
  deobfuscatorUrl = asset.deobfuscator,
} = {}) {
  return {
    name: 'java',
    commands: { java: 'launcher.js', javac: 'launcher.js' },
    assets: {
      'launcher.js': String(launcherUrl),
      'compiler.wasm': String(compilerUrl),
      'compile-classlib.bin': String(compileClasslibUrl),
      'runtime-classlib.bin': String(runtimeClasslibUrl),
      'deobfuscator.wasm': String(deobfuscatorUrl),
    },
  };
}

export default java;
