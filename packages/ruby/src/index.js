/**
 * Ruby for OpenWebContainer: CRuby compiled to WASI (ruby.wasm), with RubyGems and Bundler.
 *
 *   const wc = await WebContainer.boot({ languages: [ruby()] });
 */
const COMMANDS = ['ruby', 'irb', 'gem', 'bundle', 'bundler', 'rake', 'erb'];

export function ruby({
  launcherUrl = new URL('./launcher.js', import.meta.url).href,
  wasmUrl = new URL('./ruby.wasm.gz', import.meta.url).href,
  gemHome = '/home/.gem/ruby/4.0.0',
} = {}) {
  return {
    name: 'ruby',
    commands: Object.fromEntries(COMMANDS.map((command) => [command, 'launcher.js'])),
    assets: { 'launcher.js': launcherUrl, 'ruby.wasm': wasmUrl },
    env: { GEM_HOME: gemHome },
  };
}

export default ruby;
