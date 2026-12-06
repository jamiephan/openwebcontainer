//! owc-proxy: the OpenWebContainer edge companion, as a Cloudflare Worker.
//!
//! * `GET  /__owc/health`              – liveness + feature flags
//! * `ANY  /__owc/proxy?url=<abs url>` – CORS-enabling HTTP proxy
//! * `GET  /__owc/npm/<path>`          – npm registry mirror (Cache API backed)
//! * `GET  /__owc/relay?host&port&tls` – raw TCP (optionally TLS) over WebSocket
//!
//! Everything that does not need the Workers runtime lives in [`logic`] and is
//! unit-tested natively (`cargo test`). The runtime glue in `worker_impl` is
//! only compiled for `wasm32`.

pub mod logic;

#[cfg(target_arch = "wasm32")]
mod worker_impl;
