import type { LanguagePackage } from '@openwebcontainer/nodejs';

export interface JavaOptions {
  /** URLs of the package's files, to host them elsewhere. Default: next to this module. */
  launcherUrl?: string | URL;
  /** javac and TeaVM, 4.6 MiB. */
  compilerUrl?: string | URL;
  /** The class library as javac sees it. */
  compileClasslibUrl?: string | URL;
  /** The class library that is compiled into programs. */
  runtimeClasslibUrl?: string | URL;
  /** Reads debug information, for stack traces. */
  deobfuscatorUrl?: string | URL;
}

/**
 * The commands `java` and `javac` for a container:
 *
 * ```js
 * const wc = await WebContainer.boot({ languages: [java()] });
 * await wc.spawn('java', ['Main.java']);
 * ```
 *
 * Nothing is downloaded until one of them runs.
 */
export function java(options?: JavaOptions): LanguagePackage;
export default java;
