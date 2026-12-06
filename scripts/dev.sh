#!/usr/bin/env bash
# Serve the demo + Rust proxy worker locally (wrangler dev), building first if needed.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f dist/web/index.html ] || node scripts/build.mjs
cd crates/owc-proxy
exec ../../node_modules/.bin/wrangler dev --ip 127.0.0.1 --port "${PORT:-8787}" "$@"
