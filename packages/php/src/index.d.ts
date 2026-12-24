import type { LanguagePackage } from '@openwebcontainer/nodejs';

/** Where the package's files are served from, if not next to its `index.js`. */
export interface PhpOptions {
  launcherUrl?: string;
  cliScriptUrl?: string;
  cliWasmUrl?: string;
  cgiScriptUrl?: string;
  cgiWasmUrl?: string;
  extensionsUrl?: string;
  composerUrl?: string;
}

/** PHP 8.5 and Composer: `boot({ languages: [php()] })`. */
export function php(options?: PhpOptions): LanguagePackage;
