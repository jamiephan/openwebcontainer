# Contributing

## Development

```bash
npm ci                 # JS dependencies (Rust toolchain comes from rust-toolchain.toml)
npm run build          # wasm-pack + esbuild → dist/web
npm run dev            # demo + proxy on http://127.0.0.1:8787
```

Before opening a PR, run what CI runs:

```bash
cargo fmt --all --check && cargo fmt --manifest-path crates/owc-proxy/Cargo.toml --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace && cargo test --manifest-path crates/owc-proxy/Cargo.toml
node --test packages/openwebcontainer/test/node-polyfills/
npm run build && node tests/e2e/run.mjs --stress
```

## Pull requests

* PRs are **squash-merged**, and the **PR title** becomes the commit on `main`. It must be a
  [Conventional Commit](https://www.conventionalcommits.org/) (checked by the *PR title* workflow):
  `feat(shell): add job control`, `fix(npm): handle peer ranges`, `docs: …`, `ci: …`, `chore(deps): …`.
* Breaking changes: add `!` (`feat(api)!: rename spawn options`) or a `BREAKING CHANGE:` footer.
* The **CI** workflow must pass. Its jobs:

| Job | OS | What it checks |
|---|---|---|
| Lint | Linux | `rustfmt`, `clippy -D warnings` (native + wasm32) |
| Rust tests | Linux, Windows, macOS | `cargo test` for the workspace and the proxy |
| Node builtins parity | Linux | 293 tests comparing the polyfills with real Node (pinned in `.nvmrc`); Linux-only because OWC emulates Node on Linux |
| Build | Linux, Windows, macOS | WASM kernel + JS bundles (uploaded per OS) |
| E2E | Linux, Windows, macOS | Playwright/Chromium suite against `wrangler dev` using that OS's build; on Linux also proxy smoke tests and `wrangler deploy --dry-run` |
| Demo templates & examples | Linux | Installs, starts and renders every starter in `examples/demo/templates/` (`node tests/e2e/run.mjs --templates`), then runs every example in `examples/` (`node tests/e2e/run.mjs --examples`) |
| CI passed | — | Aggregate status — use this as the single required check in branch protection |
| Deploy demo | Linux | On pushes to `main` only, after *CI passed*: deploys the tested build to <https://openwebcontainer-demo.jamiephan.workers.dev> (`wrangler deploy --env demo`) and checks the live site |

### Demo vs. production

* **Demo** (`[env.demo]` in `crates/owc-proxy/wrangler.toml`, worker `openwebcontainer-demo`): follows `main`.
  Locked down for public use: `ALLOWED_HOSTS` allow-list (the npm mirror is unaffected), private
  addresses blocked, TCP relay off.
* **Production** (top-level worker `owc-proxy`): deployed by the *Release* workflow from tagged releases.

## Releases & versioning

Versions follow [SemVer](https://semver.org/) and are managed by
[release-please](https://github.com/googleapis/release-please) from the commit history:

1. Each push to `main` updates an open **`chore: release X.Y.Z`** PR with the next version and
   `CHANGELOG.md`. `feat` → minor, `fix`/`perf`/`deps` → patch, breaking → major (minor while < 1.0).
   One version covers the whole repo: the Cargo workspace, `owc-proxy`, the `openwebcontainer`
   npm package, both lockfiles and `process.versions.owc`.
2. Merging the release PR creates the `vX.Y.Z` tag and GitHub Release. The *Release* workflow then
   builds and tests the tag, attaches the npm tarball, the web bundle and `SHA256SUMS.txt`, deploys
   the Worker to Cloudflare (`production` environment), and publishes the npm package with provenance.
3. *Actions → Release → Run workflow* re-deploys the current `main` without cutting a release.

### One-time repository setup

| Setting | Why |
|---|---|
| Secrets `CLOUDFLARE_API_TOKEN` (template *Edit Cloudflare Workers*) and `CLOUDFLARE_ACCOUNT_ID` | Cloudflare deploys (skipped with a notice until set) |
| npm Trusted Publisher on npmjs.com (repo `jamiephan/openwebcontainer`, workflow `release.yml`) | npm publish via OIDC, no token |
| Secret `RELEASE_PLEASE_TOKEN` (optional; fine-grained PAT with *contents* + *pull requests* write) | Lets CI run on release PRs; without it, push an empty commit to the release PR or re-run checks manually |
| *Settings → Actions → General → Allow GitHub Actions to create and approve pull requests* | Required for release-please with the default token |
| Branch protection on `main`: require *CI passed* and *Conventional Commit title*, squash merge only | Keeps `main` releasable |

Set `ALLOWED_HOSTS` in `crates/owc-proxy/wrangler.toml` (or as a Worker variable) before a public
deploy — an open proxy is abusable.
