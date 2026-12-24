// Files the language packages' builds take from outside npm.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROUNDS = 4;

/**
 * Download a file once, into the `cache` directory, refusing anything but the pinned bytes.
 * `urls` are tried in order, and all of them again after a pause: one host being unreachable for a
 * moment must not fail a build or a release.
 */
export async function download({ urls, integrity }, cache, { pause = 2000 } = {}) {
  const [algorithm, expected] = integrity.split(/-(.*)/);
  const matches = (bytes) => createHash(algorithm).update(bytes).digest('base64') === expected;
  const file = path.join(cache, path.basename(urls[0]));
  if (existsSync(file)) {
    const bytes = readFileSync(file);
    if (matches(bytes)) return bytes;
  }
  let errors;
  for (let round = 0; round < ROUNDS; round++) {
    if (round) await new Promise((r) => setTimeout(r, pause * 2 ** (round - 1)));
    errors = [];
    for (const url of urls) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!matches(bytes)) throw new Error('integrity mismatch');
        mkdirSync(cache, { recursive: true });
        writeFileSync(file, bytes);
        return bytes;
      } catch (e) {
        errors.push(`${url}: ${e.cause?.message || e.cause?.code || e.message}`);
      }
    }
    console.warn(`download failed (${round + 1}/${ROUNDS}): ${errors.join('; ')}`);
  }
  throw new Error(`could not download ${path.basename(file)}: ${errors.join('; ')}`);
}
