# Changelog

## [0.6.0](https://github.com/jamiephan/openwebcontainer/compare/v0.5.0...v0.6.0) (2026-12-07)


### Features

* **demo:** add VitePress, Starlight and Vitest templates, plus Node compat fixes ([#24](https://github.com/jamiephan/openwebcontainer/issues/24)) ([c8ca2b9](https://github.com/jamiephan/openwebcontainer/commit/c8ca2b960d8377dd650d5607c75b8c98cee72bb5))
* example source view, 10 new examples, 9 new demo templates ([#27](https://github.com/jamiephan/openwebcontainer/issues/27)) ([de25a55](https://github.com/jamiephan/openwebcontainer/commit/de25a5577277d79791e766878170076631973265))

## [0.5.0](https://github.com/jamiephan/openwebcontainer/compare/v0.4.0...v0.5.0) (2026-12-07)


### ⚠ BREAKING CHANGES

* **runtime:** wc.stats() now returns a Promise. owc-kernel.js is a new asset that must be served next to owc-runtime.js (new boot option: kernelUrl).

### Features

* **runtime:** run the kernel in a dedicated worker ([#22](https://github.com/jamiephan/openwebcontainer/issues/22)) ([6bcbaa1](https://github.com/jamiephan/openwebcontainer/commit/6bcbaa16f730ecf7ad5f03a4129d4bdb01e58e55))

## [0.4.0](https://github.com/jamiephan/openwebcontainer/compare/v0.3.0...v0.4.0) (2026-12-07)


### Features

* **demo:** 8 new templates, streamlined editor and mobile layout, simpler CI with PR previews ([#20](https://github.com/jamiephan/openwebcontainer/issues/20)) ([74d0124](https://github.com/jamiephan/openwebcontainer/commit/74d01244b7c94a5570f6fd14d75779e041f3a853))

## [0.3.0](https://github.com/jamiephan/openwebcontainer/compare/v0.2.0...v0.3.0) (2026-12-06)


### Features

* **demo:** full template switch, preview placeholder, file icons, working Ctrl+C ([#16](https://github.com/jamiephan/openwebcontainer/issues/16)) ([cc77fae](https://github.com/jamiephan/openwebcontainer/commit/cc77fae4c9bdee7af3e12568180831308de99bc3))
* **runtime:** emulate Node.js 26.14.0, with TypeScript stripping and node:sqlite ([#18](https://github.com/jamiephan/openwebcontainer/issues/18)) ([d6f374c](https://github.com/jamiephan/openwebcontainer/commit/d6f374ca40b6b191c5ed7869a99fcd2b6e9abcf7))
* **shell:** add busybox-style applets in Rust (sed, awk, tar, gzip, …) ([#19](https://github.com/jamiephan/openwebcontainer/issues/19)) ([8e2e70c](https://github.com/jamiephan/openwebcontainer/commit/8e2e70cedff6c24eb065a793d97e14580b59543e))

## [0.2.0](https://github.com/jamiephan/openwebcontainer/compare/v0.1.0...v0.2.0) (2026-12-06)


### Features

* **demo:** framework templates, Monaco editor and file explorer ([153f414](https://github.com/jamiephan/openwebcontainer/commit/153f4140a6e8fc9cff74069935c3ebc2195404fe))
* **demo:** Monaco editor and file explorer operations ([fe7e299](https://github.com/jamiephan/openwebcontainer/commit/fe7e299c07e989db6fea83b8923b17136cf492f8))
* **demo:** starter templates for popular frameworks ([75b9382](https://github.com/jamiephan/openwebcontainer/commit/75b93825a6b61eef09af6fc09b1641a4160d99a9))
* **examples:** small API examples and framework-default demo templates ([#14](https://github.com/jamiephan/openwebcontainer/issues/14)) ([839737c](https://github.com/jamiephan/openwebcontainer/commit/839737c6a2b5c1a6e6cfd4b3976b85ed6bd46676))
* **runtime:** Node 22 compatibility for modern frameworks ([a317052](https://github.com/jamiephan/openwebcontainer/commit/a31705222e7eb7db733808098eaa4fb4b1a7a201))
* **runtime:** node:wasi and worker_threads (Vite 8, Nuxt 4, Tailwind 4) ([#12](https://github.com/jamiephan/openwebcontainer/issues/12)) ([4545346](https://github.com/jamiephan/openwebcontainer/commit/4545346ba3ea9cc6d0f3b5e6a4bf23c091de4dd9))


### Bug Fixes

* **deps:** combine Dependabot updates (RustCrypto 0.11, base64 0.23, xterm 6, esbuild 0.28) ([6093713](https://github.com/jamiephan/openwebcontainer/commit/6093713bf75905358f4cda16a976b152ecbb10d4))
* **deps:** update RustCrypto, base64, xterm and esbuild together ([ae9514a](https://github.com/jamiephan/openwebcontainer/commit/ae9514a61f12796744b8796e41edecc538227eba))
* **kernel:** stop whole process trees when an API process is killed ([ba0ce38](https://github.com/jamiephan/openwebcontainer/commit/ba0ce386244d140018728452f5810b4eeb4d8449))
* **package:** point npm entry points at the built bundle ([03a3bfb](https://github.com/jamiephan/openwebcontainer/commit/03a3bfb3b18c727074cbc5069535cd5c06ee970d))
* resolve clippy findings and apply rustfmt ([2dda369](https://github.com/jamiephan/openwebcontainer/commit/2dda3693ffcc05992e188a2dad07e55df303e508))
* **resolve:** keep package.json key order for conditional exports ([732ba13](https://github.com/jamiephan/openwebcontainer/commit/732ba13d7aadabd6a11b4d9407736f14dc483d84))
