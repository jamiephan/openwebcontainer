import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

console.log('Hello from Node', process.version, 'in', process.cwd());
for (const f of await readdir('.')) {
  const hash = createHash('sha256').update(await readFile(f)).digest('hex').slice(0, 12);
  console.log(' -', f, hash);
}
await sleep(300);
console.log({ argv: process.argv, platform: process.platform, memory: process.memoryUsage().heapUsed > 0 });
