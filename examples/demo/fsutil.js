// File helpers shared by the explorer: importing files/folders from the host computer into the
// container (binary-safe: contents stay Uint8Array) and writing them back. No DOM access, so it
// can be unit-tested with mocked File System Access handles.

/** Directories skipped when importing a folder (huge and/or reproducible). */
export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache',
  '.parcel-cache', '.vercel', '.netlify', '.output', '.idea', '.vscode-test', '__pycache__',
]);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);
export const shouldSkip = (name, isDir) => (isDir ? SKIP_DIRS.has(name) : SKIP_FILES.has(name));

/** Join a container-relative directory ('.' = workdir) and a relative path. */
export const join = (dir, name) => (!dir || dir === '.' ? name : `${dir}/${name}`);
export const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.');
export const basename = (p) => p.slice(p.lastIndexOf('/') + 1);

/** Heuristic: NUL bytes or invalid UTF-8 in the first 8 KiB mean "binary, don't edit as text". */
export function isBinary(bytes) {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return true;
  try {
    // A multi-byte sequence may be cut at the 8 KiB boundary: decode in streaming mode.
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: head.length < bytes.length });
    return false;
  } catch {
    return true;
  }
}

const readBytes = async (file) => new Uint8Array(await file.arrayBuffer());

/**
 * Recursively read a FileSystemDirectoryHandle (File System Access API) into a FileSystemTree
 * for `wc.mount()`. Skips SKIP_DIRS / SKIP_FILES unless `skip` says otherwise.
 * @returns {Promise<{ tree: object, files: number, bytes: number, skipped: string[] }>}
 */
export async function readDirectoryHandle(handle, { skip = shouldSkip, onProgress } = {}) {
  const stats = { files: 0, bytes: 0, skipped: [] };
  const walk = async (dir, prefix) => {
    const tree = {};
    for await (const entry of dir.values()) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const isDir = entry.kind === 'directory';
      if (skip(entry.name, isDir)) {
        stats.skipped.push(rel);
        continue;
      }
      if (isDir) {
        tree[entry.name] = { directory: await walk(entry, rel) };
      } else {
        const contents = await readBytes(await entry.getFile());
        tree[entry.name] = { file: { contents } };
        stats.files++;
        stats.bytes += contents.length;
        onProgress?.(stats.files, rel);
      }
    }
    return tree;
  };
  const tree = await walk(handle, '');
  return { tree, ...stats };
}

/**
 * Flatten dropped items (`DataTransferItem.webkitGetAsEntry()` results) into `{ path, file }`.
 * Must be given the entries collected synchronously in the drop handler.
 */
export async function readDroppedEntries(entries, { skip = shouldSkip } = {}) {
  const out = [];
  const skipped = [];
  const fileOf = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));
  const readAll = async (reader) => {
    const all = [];
    // readEntries() returns results in batches (100 in Chromium) until an empty batch.
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return all;
      all.push(...batch);
    }
  };
  const walk = async (entry, prefix) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (skip(entry.name, entry.isDirectory)) return void skipped.push(rel);
    if (entry.isDirectory) {
      const children = await readAll(entry.createReader());
      if (!children.length) out.push({ path: rel, dir: true });
      for (const child of children) await walk(child, rel);
    } else if (entry.isFile) {
      out.push({ path: rel, file: await fileOf(entry) });
    }
  };
  for (const entry of entries) if (entry) await walk(entry, '');
  return { items: out, skipped };
}

/** `<input type=file [webkitdirectory]>` FileList → `{ path, file }`, honouring skip rules. */
export function fileListItems(fileList, { skip = shouldSkip } = {}) {
  const items = [];
  const skipped = new Set();
  for (const file of fileList) {
    const rel = file.webkitRelativePath || file.name;
    const parts = rel.split('/');
    const bad = parts.findIndex((part, i) => skip(part, i < parts.length - 1));
    if (bad >= 0) skipped.add(parts.slice(0, bad + 1).join('/'));
    else items.push({ path: rel, file });
  }
  return { items, skipped: [...skipped] };
}

/** Write `{ path, file | dir }` items below `baseDir` in the container. */
export async function writeItems(wc, baseDir, items, { onProgress } = {}) {
  const made = new Set();
  const mkdirp = async (dir) => {
    if (dir === '.' || made.has(dir)) return;
    await wc.fs.mkdir(dir, { recursive: true });
    made.add(dir);
  };
  let n = 0;
  let bytes = 0;
  for (const item of items) {
    const dest = join(baseDir, item.path);
    if (item.dir) {
      await mkdirp(dest);
      continue;
    }
    await mkdirp(dirname(dest));
    const data = item.data ?? (await readBytes(item.file));
    await wc.fs.writeFile(dest, data);
    bytes += data.length;
    onProgress?.(++n, items.length, item.path);
  }
  return { files: n, bytes };
}

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Write the container directory `dir` back into a FileSystemDirectoryHandle: creates missing
 * files/folders and overwrites files whose bytes differ. Never deletes anything on the host.
 */
export async function syncToHandle(wc, dir, handle, { skip = shouldSkip, onProgress } = {}) {
  const stats = { written: 0, unchanged: 0 };
  const walk = async (src, dst) => {
    for (const e of await wc.fs.readdir(src, { withFileTypes: true })) {
      if (skip(e.name, e.isDirectory())) continue;
      const p = join(src, e.name);
      if (e.isDirectory()) {
        await walk(p, await dst.getDirectoryHandle(e.name, { create: true }));
      } else if (e.isFile()) {
        const data = await wc.fs.readFile(p);
        const fh = await dst.getFileHandle(e.name, { create: true });
        const existing = await readBytes(await fh.getFile());
        if (sameBytes(existing, data)) {
          stats.unchanged++;
          continue;
        }
        const w = await fh.createWritable();
        await w.write(data);
        await w.close();
        stats.written++;
        onProgress?.(stats.written, p);
      }
    }
  };
  await walk(dir, handle);
  return stats;
}

export const formatBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
