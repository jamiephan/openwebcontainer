#!/usr/bin/env node
// Cross-platform build step for the Cloudflare Worker (wrangler.toml [build] command):
// installs worker-build if missing (pinned to the `worker` crate's minor version), then runs it.
import { spawnSync } from 'node:child_process';

const WORKER_BUILD_VERSION = '^0.9';
const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit' });
const exists = spawnSync('worker-build', ['--version'], { stdio: 'ignore' }).status === 0;
if (!exists) {
  console.log(`worker-build not found; installing ${WORKER_BUILD_VERSION} with cargo`);
  const r = run('cargo', ['install', '-q', 'worker-build', '--version', WORKER_BUILD_VERSION]);
  if (r.status !== 0) process.exit(r.status ?? 1);
}
const r = run('worker-build', ['--release', ...process.argv.slice(2)]);
process.exit(r.status ?? 1);
