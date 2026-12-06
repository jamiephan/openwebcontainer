//! OpenWebContainer core.
//!
//! Platform-independent pieces of the in-browser Node.js runtime: the virtual filesystem,
//! the process/pipe/TTY kernel, the POSIX-ish shell, the npm client and Node's module
//! resolution algorithm. Everything here compiles both natively (for tests) and to
//! `wasm32-unknown-unknown` (where `owc-wasm` wires it to the browser).

pub mod applets;
pub mod builtins;
pub mod errno;
pub mod kernel;
pub mod modserve;
pub mod npm;
pub mod path;
pub mod resolve;
pub mod shell;
pub mod vfs;

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
