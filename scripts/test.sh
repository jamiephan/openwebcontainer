#!/usr/bin/env bash
# Build, then run native Rust tests, builtin-parity tests and the browser e2e suite.
set -euo pipefail
cd "$(dirname "$0")/.."
cargo test --workspace
node --test packages/nodejs/test/node-polyfills/ packages/nodejs/test/*.test.mjs
node scripts/build.mjs
node tests/e2e/run.mjs "$@"
