// Composer downloads archives one at a time without ext-curl, which dominates `composer install` in a
// real project. The lockfile says what it is going to ask for, so those are fetched ahead, a few at
// once, and handed to PHP when it gets there.
const fs = require('fs');
const path = require('path');

const PARALLEL = 8;
const downloads = new Map();

/**
 * GitHub's archive API only redirects to codeload. Going there directly saves a round trip and the
 * API's 60 anonymous requests an hour, which one `composer install` behind a shared address exhausts.
 */
export const direct = (url) => url.replace(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/zipball\//, 'https://codeload.github.com/$1/legacy.zip/');

/** Start fetching what `composer <args>` will need. Anything that fails is left to Composer. */
export function prefetch(args) {
  const command = args.find((a) => !a.startsWith('-'));
  if (!['install', 'i'].includes(command) || args.some((a) => /^(-d|--working-dir|--dry-run|--prefer-source)/.test(a))) return;
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync('composer.lock', 'utf8'));
  } catch {
    return;
  }
  const packages = [...(lock.packages ?? []), ...(args.includes('--no-dev') ? [] : (lock['packages-dev'] ?? []))];
  const queue = packages
    .filter((p) => /^https?:/.test(p.dist?.url ?? '') && !fs.existsSync(path.join('vendor', p.name)))
    .map(({ dist }) => {
      let start;
      const done = new Promise((resolve) => (start = resolve)).then(async () => {
        const r = await fetch(direct(dist.url));
        return r.ok ? { status: r.status, statusText: r.statusText, headers: [...r.headers], bytes: await r.arrayBuffer() } : null;
      }).catch(() => null);
      downloads.set(dist.url, done);
      return () => {
        start();
        return done;
      };
    });
  const next = async () => {
    while (queue.length) await queue.shift()();
  };
  for (let i = 0; i < PARALLEL; i++) next();
}

/** The response fetched ahead for `url`, once: null if there is none. */
export async function prefetched(url) {
  const done = downloads.get(url);
  downloads.delete(url);
  return done ? done : null;
}
