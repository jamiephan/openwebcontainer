<!-- PR title must be a Conventional Commit, e.g. `feat(shell): add job control` or `fix(npm): handle peer ranges`.
     It becomes the squash-merge commit and drives the next version (feat = minor, fix = patch, `!` = breaking). -->

## What & why


## How it was tested

- [ ] `cargo fmt --all --check` and `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace`
- [ ] `node --test packages/openwebcontainer/test/node-polyfills/`
- [ ] `npm run build && node tests/e2e/run.mjs --stress` (runtime / browser changes; `--all` adds every demo template and example)
