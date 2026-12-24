import type { LanguagePackage } from '@openwebcontainer/nodejs';

export type PythonAsset = 'launcher.js' | 'pyodide.asm.js' | 'pyodide.asm.wasm' | 'stdlib.zip' | 'pip.zip' | 'packages.json';

export interface PythonOptions {
  /** Directory that serves this package's `dist` files (default: next to the module). */
  baseUrl?: string;
  /** URLs of single files; they win over `baseUrl`. */
  assets?: Partial<Record<PythonAsset, string>>;
  /** Package index for `pip install` (default: https://pypi.org/simple). */
  indexUrl?: string;
  /**
   * Directory with the wheels of the Pyodide distribution, which pip uses besides the index
   * (default: the matching release on jsDelivr).
   */
  packagesUrl?: string;
}

/** Python for `WebContainer.boot({ languages: [python()] })`: adds `python`, `python3`, `pip` and `pip3`. */
export function python(options?: PythonOptions): LanguagePackage;
export default python;
