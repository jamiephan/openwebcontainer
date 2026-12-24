/**
 * PHP for OpenWebContainer: `boot({ languages: [php()] })` adds the `php` and `composer` commands.
 * Nothing is downloaded until one of them runs.
 */
export function php({
  launcherUrl = new URL('./launcher.js', import.meta.url).href,
  cliScriptUrl = new URL('./php-cli.js', import.meta.url).href,
  cliWasmUrl = new URL('./php-cli.wasm.gz', import.meta.url).href,
  cgiScriptUrl = new URL('./php-cgi.js', import.meta.url).href,
  cgiWasmUrl = new URL('./php-cgi.wasm.gz', import.meta.url).href,
  extensionsUrl = new URL('./extensions.bin.gz', import.meta.url).href,
  composerUrl = new URL('./composer.phar', import.meta.url).href,
} = {}) {
  return {
    name: 'php',
    commands: { php: 'launcher.js', composer: 'launcher.js' },
    assets: {
      'launcher.js': launcherUrl,
      'php-cli.js': cliScriptUrl,
      'php-cli.wasm.gz': cliWasmUrl,
      'php-cgi.js': cgiScriptUrl,
      'php-cgi.wasm.gz': cgiWasmUrl,
      'extensions.bin.gz': extensionsUrl,
      'composer.phar': composerUrl,
    },
  };
}
