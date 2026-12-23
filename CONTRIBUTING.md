# Contributing

## Building from source

Requirements:

- Rust stable with the `wasm32-unknown-unknown` target. `rust-toolchain.toml` selects it, so
  `rustup` installs it automatically.
- [`wasm-pack`](https://rustwasm.github.io/wasm-pack/). CI uses 0.13.1.
- Node.js at the version in `.nvmrc` (26.14.0). The builtin-parity tests compare against it.
- Only for building the proxy Worker: `worker-build`. Its version must match the minor version
  of the `worker` crate (0.9). `scripts/worker-build.mjs` installs it when it is missing.

```bash
npm ci
npm run build      # wasm-pack (owc-wasm) + esbuild → packages/*/dist and dist/web
npm run dev        # wrangler dev: demo + proxy on http://127.0.0.1:8787 (PORT=… to change)
```

`npm run dev` serves:

- the demo IDE at `/`
- the API examples at `/examples/` (see [`examples/README.md`](examples/README.md))
- the proxy at `/__owc/*`

`npm run build` produces these outputs:

- `packages/nodejs/dist/`: the npm package (`openwebcontainer.js`, `owc-kernel.js`, `owc-sw.js`,
  `owc-runtime.js`, `owc_wasm_bg.wasm`, `owc-sqlite3.wasm`, `index.d.ts`)
- `packages/{python,ruby,php,java}/dist/`: the language packages
- `dist/web/`: the demo site (package files, demo, examples, templates, `_headers`)

To try a local build in another project, run `npm pack` in the packages it uses, then
install the resulting tarballs.

Repository layout:

```
crates/owc-core        kernel, VFS, shell, coreutils/applets, npm, resolver, module server (Rust)
crates/owc-jsmod       JS module lexer: ESM rewriting + CJS export detection (Rust, no deps)
crates/owc-wasm        wasm-bindgen bindings (kernel + crypto/zlib primitives)
crates/owc-proxy       Cloudflare Worker in Rust (standalone cargo project): proxy, npm mirror, relay, static hosting
packages/nodejs
  src/index.js         public API + host (workers, SAB syscalls, SW bridge)
  src/sw.js            Service Worker: module serving, previews, preview runtime, WS relay
  src/runtime/         worker runtime: syscalls, process, loader, timers, stdio
  src/node/            Node.js builtin modules
  test/node-polyfills/ parity tests of the builtins against real Node
packages/{python,ruby,php,java}
  build.mjs            fills dist/ (see scripts/languages.mjs)
  src/index.js         the LanguagePackage: commands and asset URLs
  src/launcher.js      runs in the container and hosts the language's wasm runtime
examples/              small API examples; examples/demo is the demo IDE and its templates
tests/e2e              Playwright end-to-end tests
scripts/               build, dev, test and worker-build scripts
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit together.

## Testing

```bash
cargo test --workspace                                   # kernel, shell, npm, VFS, resolver, lexer
cargo test --manifest-path crates/owc-proxy/Cargo.toml   # proxy logic
node --test packages/nodejs/test/node-polyfills/  # builtins vs. real Node
npm test                                                 # all of the above except the proxy, then build + e2e (core)
```

The browser end-to-end suite runs headless Chromium against a `wrangler dev` that it starts
itself. Run `npm run build` first.

```bash
node tests/e2e/run.mjs                   # core suite (default)
node tests/e2e/run.mjs --stress          # core + slower npm/Vite/HMR tests
node tests/e2e/run.mjs --templates       # install, start and render every demo template
node tests/e2e/run.mjs --examples        # every example in examples/*/
node tests/e2e/run.mjs --languages       # Python, Ruby, PHP and Java (--only python: for one)
node tests/e2e/run.mjs --all             # everything
```

To work on one language without rebuilding the rest, build it into a copy of the site:

```bash
node scripts/languages.mjs python --web /tmp/web-python
node tests/e2e/run.mjs --languages --only python: --web /tmp/web-python
```

Useful flags:

| Flag | Effect |
|---|---|
| `--workers N` | Runs tests on N pages in parallel (default `min(4, CPUs)`). Each worker has its own browser context, Service Worker and container. |
| `--only <name>` | Runs only the matching test or template, e.g. `--templates --only next`. |
| `--retries N` | Retries failing tests. |
| `--headed` | Shows the browser. |
| `--verbose` | Always prints the browser console tail for failing tests. |
| `--port N` | Port for the `wrangler dev` the runner starts (default 8790). |
| `--url <url>` | Runs against an existing server instead of starting `wrangler dev`. |

The proxy has its own smoke tests: `cd crates/owc-proxy && node test/smoke.mjs http://127.0.0.1:8787`.
See its [README](crates/owc-proxy/README.md#build-run-test).

Before opening a PR, run what CI runs:

```bash
cargo fmt --all --check && cargo fmt --manifest-path crates/owc-proxy/Cargo.toml --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace && cargo test --manifest-path crates/owc-proxy/Cargo.toml
node --test packages/nodejs/test/node-polyfills/
npm run build && node tests/e2e/run.mjs --all   # what CI runs; --stress is a quicker subset
```

### Demo templates

Each starter is a plain project folder in `examples/demo/templates/<key>/`, generated by the
framework's own scaffolding CLI. Its label, start command and e2e expectation live in
`examples/demo/templates.js`. To add or refresh one, follow
[examples/README.md](examples/README.md#demo-templates), then run
`node tests/e2e/run.mjs --templates --only <key>`.

## CI

The **CI** workflow (`.github/workflows/ci.yml`) runs on Ubuntu only. It has these jobs:

| Job | What it does |
|---|---|
| `lint` | `rustfmt`, and `clippy -D warnings` for native, wasm32 and the proxy. |
| `rust-test` | `cargo test` for the workspace and the proxy. |
| `build-test` (*Build & E2E*) | `npm run build`, the PR preview deploy (see below), then the whole browser suite in one run: `node tests/e2e/run.mjs --all --workers 4 --retries 1` (core, stress, every demo template and every example). It finishes with the proxy smoke tests and `wrangler deploy --dry-run`. |
| `ci-ok` (*CI passed*) | Aggregates the results. Use it as the single required check. |
| `deploy-demo` | Runs on pushes to `main` only, after `ci-ok`. See below. |

- **PR previews:** for pull requests from branches in this repository, the *Build & E2E* job
  uploads the build to Cloudflare. The preview is served at
  `https://pr-<number>-openwebcontainer-demo.jamiephan.workers.dev`, and a bot comments the
  link on the PR (the comment is updated on every push). PRs from forks get no preview.
- **Demo:** `deploy-demo` deploys each green push to `main` to
  <https://openwebcontainer-demo.jamiephan.workers.dev> (`wrangler deploy --env demo`), then
  checks the live site.

### Demo vs. production Worker

- **Demo** (`[env.demo]` in `crates/owc-proxy/wrangler.toml`, worker `openwebcontainer-demo`)
  follows `main`. It is locked down for public use: `ALLOWED_HOSTS` is an allow-list (the npm
  mirror is unaffected), private addresses are blocked, and the TCP relay is off.
- **Production** (the top-level worker `owc-proxy`) is deployed by the *Release* workflow from
  tagged releases.

## Pull requests

- PRs are **squash-merged**, and the **PR title** becomes the commit message on `main`. The
  title must be a [Conventional Commit](https://www.conventionalcommits.org/), which the
  *PR title* workflow checks. For example: `feat(shell): add job control`,
  `fix(npm): handle peer ranges`, `docs: …`, `ci: …`, `chore(deps): …`.
- For breaking changes, add `!` (`feat(api)!: rename spawn options`) or a `BREAKING CHANGE:`
  footer.
- CI must pass.

## Releases & versioning

Versions follow [SemVer](https://semver.org/). [release-please](https://github.com/googleapis/release-please)
manages them from the commit history:

1. Each push to `main` updates an open **`chore: release X.Y.Z`** PR with the next version and
   the `CHANGELOG.md` entry.
   - `feat` → minor
   - `fix`/`perf`/`deps` → patch
   - breaking → major (minor while the version is below 1.0)

   One version covers the whole repo: the Cargo workspace, `owc-proxy`, all
   `@openwebcontainer/*` npm packages, both lockfiles and `process.versions.owc`.
2. Merging the release PR creates the `vX.Y.Z` tag and a GitHub Release. The *Release*
   workflow then:
   - builds and tests the tag
   - attaches the npm tarballs, the web bundle and `SHA256SUMS.txt`
   - deploys the Worker to Cloudflare (`production` environment)
   - publishes the npm packages with provenance
3. *Actions → Release → Run workflow* redeploys the current `main` without cutting a release.

### One-time repository setup

| Setting | Why |
|---|---|
| Secrets `CLOUDFLARE_API_TOKEN` (template *Edit Cloudflare Workers*) and `CLOUDFLARE_ACCOUNT_ID` | Cloudflare deploys. They are skipped with a notice until these are set. |
| npm Trusted Publisher on npmjs.com for **each** `@openwebcontainer/*` package (the scope and a first version of each package must exist before one can be configured; repo `jamiephan/openwebcontainer`, workflow `release.yml`) | Publishes to npm via OIDC, with no token. |
| Secret `RELEASE_PLEASE_TOKEN` (optional: a fine-grained PAT with *contents* and *pull requests* write) | Lets CI run on release PRs. Without it, push an empty commit to the release PR or re-run the checks manually. |
| *Settings → Actions → General → Allow GitHub Actions to create and approve pull requests* | Required for release-please with the default token. |
| Branch protection on `main`: require *CI passed* and *Conventional Commit title*, squash merge only | Keeps `main` releasable. |

Before a public deploy, set `ALLOWED_HOSTS` in `crates/owc-proxy/wrangler.toml` (or as a
Worker variable). An open proxy is abusable.
