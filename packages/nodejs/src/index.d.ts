// Type definitions for OpenWebContainer (API-compatible with the core of @webcontainer/api).

export type Unsubscribe = () => void;

export interface FileSystemTree {
  [name: string]: DirectoryNode | FileNode | SymlinkNode;
}
export interface DirectoryNode {
  directory: FileSystemTree;
}
export interface FileNode {
  file: { contents: string | Uint8Array };
}
export interface SymlinkNode {
  file: { symlink: string };
}

/**
 * A programming language that programs in the container can use besides Node.js. Created by the
 * language packages: `python()` from `@openwebcontainer/python`, `ruby()`, `php()`, `java()`.
 */
export interface LanguagePackage {
  name: string;
  /** Command name (installed in /usr/local/bin) → asset name of the launcher script it runs. */
  commands: Record<string, string>;
  /** Asset name → URL. Fetched when a command first needs it; `*.gz` is decompressed. */
  assets: Record<string, string>;
  /** Environment variables for every process. */
  env?: Record<string, string>;
  /** Extra files, mounted at `/`. */
  files?: FileSystemTree;
}

export interface BootOptions {
  /** Languages besides Node.js, e.g. `[python(), ruby()]`. Nothing is downloaded until first use. */
  languages?: LanguagePackage[];
  /** Name of the working directory, mounted at `/home/<workdirName>` (default `project`). */
  workdirName?: string;
  coep?: 'require-corp' | 'credentialless' | 'none';
  /**
   * Base URL of an owc-proxy deployment (e.g. `'/__owc'` or `'https://proxy.example.workers.dev/__owc'`).
   * Used for outbound HTTP(S) from processes, raw TCP (relay) and the npm registry mirror.
   * `undefined` = auto-detect `/__owc/health` on the page origin; `null` = no proxy.
   */
  proxyUrl?: string | null;
  /** npm registry URL (default: `${proxyUrl}/npm` or https://registry.npmjs.org). */
  npmRegistry?: string;
  /** Allow raw TCP through the proxy relay (default true). */
  relay?: boolean;
  /** Extra environment variables for every process. */
  env?: Record<string, string>;
  serviceWorkerUrl?: string;
  serviceWorkerScope?: string;
  /** URL of owc-kernel.js, the dedicated worker the kernel runs in. */
  kernelUrl?: string;
  runtimeUrl?: string;
  wasmUrl?: string;
  /** URL of owc-sqlite3.wasm, fetched the first time a process opens a node:sqlite database. */
  sqliteWasmUrl?: string;
  /**
   * TypeScript type stripping, on by default like Node 26 (`node file.ts`, `require('./x.cts')`,
   * `import './x.mts'`). Node's own stripper (amaro) is fetched on first use from `amaroUrl`
   * (default jsDelivr), unless `amaro` is installed in the project or globally. `false` disables it.
   */
  typescript?: false | { amaroUrl?: string };
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | number | boolean>;
  /** Set to false to discard output. */
  output?: boolean;
  /** Attach a pseudo terminal of the given size (enables interactive shells, raw mode, colors). */
  terminal?: { cols: number; rows: number };
}

export interface WebContainerProcess {
  readonly pid: number;
  /** Combined stdout/stderr (or terminal output) as decoded text. */
  readonly output: ReadableStream<string>;
  /** Process stdin (or keyboard input when a terminal is attached). */
  readonly input: WritableStream<string | Uint8Array>;
  /** Resolves with the exit code. */
  readonly exit: Promise<number>;
  kill(signal?: string): void;
  resize(dimensions: { cols: number; rows: number }): void;
}

export interface DirEnt<T> {
  name: T;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface IFSWatcher {
  close(): void;
}

export interface FileSystemAPI {
  readdir(path: string, options: 'buffer' | { encoding: 'buffer'; withFileTypes?: false }): Promise<Uint8Array[]>;
  readdir(path: string, options?: { encoding?: string | null; withFileTypes?: false } | string | null): Promise<string[]>;
  readdir(path: string, options: { encoding: 'buffer'; withFileTypes: true }): Promise<DirEnt<Uint8Array>[]>;
  readdir(path: string, options: { encoding?: string | null; withFileTypes: true }): Promise<DirEnt<string>[]>;
  readFile(path: string, encoding?: null): Promise<Uint8Array>;
  readFile(path: string, encoding: string): Promise<string>;
  writeFile(path: string, data: string | Uint8Array, options?: string | { encoding?: string | null } | null): Promise<void>;
  mkdir(path: string, options?: { recursive?: false }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  watch(path: string, options?: { encoding?: string | null; recursive?: boolean } | null, listener?: (event: 'rename' | 'change', filename: string) => void): IFSWatcher;
  watch(path: string, listener?: (event: 'rename' | 'change', filename: string) => void): IFSWatcher;
  /** OpenWebContainer extension. */
  stat(path: string): Promise<{ size: number; mode: number; mtimeMs: number; type: 'file' | 'dir' | 'symlink'; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }>;
  /** OpenWebContainer extension. */
  exists(path: string): Promise<boolean>;
}

export type PortListener = (port: number, type: 'open' | 'close', url: string) => void;
export type ServerReadyListener = (port: number, url: string) => void;
export type ErrorListener = (error: { message: string }) => void;
export type OpenListener = (text: string) => void;

export interface ExportOptions {
  format?: 'json' | 'binary';
  excludes?: string[];
}

export declare class WebContainer {
  static boot(options?: BootOptions): Promise<WebContainer>;
  readonly fs: FileSystemAPI;
  readonly workdir: string;
  readonly path: string;
  spawn(command: string, args: string[], options?: SpawnOptions): Promise<WebContainerProcess>;
  spawn(command: string, options?: SpawnOptions): Promise<WebContainerProcess>;
  mount(snapshotOrTree: FileSystemTree | Uint8Array | ArrayBuffer, options?: { mountPoint?: string }): Promise<void>;
  export(path: string, options?: ExportOptions & { format?: 'json' }): Promise<FileSystemTree>;
  export(path: string, options: ExportOptions & { format: 'binary' }): Promise<Uint8Array>;
  on(event: 'port', listener: PortListener): Unsubscribe;
  on(event: 'server-ready', listener: ServerReadyListener): Unsubscribe;
  on(event: 'error', listener: ErrorListener): Unsubscribe;
  on(event: 'xdg-open', listener: OpenListener): Unsubscribe;
  setPreviewScript(scriptSrc: string, options?: { type?: 'module' | 'importmap'; defer?: boolean; async?: boolean }): Promise<void>;
  /** OpenWebContainer extension: preview URL for a port. */
  previewUrl(port: number): string;
  /** OpenWebContainer extension: debugging info (asks the kernel worker). */
  stats(): Promise<{ bytes: number; inodes: number; processes: Array<{ pid: number; ppid: number; argv: string[]; cwd: string; kind: 'worker' | 'native' }>; proxy: string | null }>;
  /** Stop every process and release the container; boot() may be called again afterwards. */
  teardown(): void;
}

export default WebContainer;
