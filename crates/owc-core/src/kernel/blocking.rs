//! Blocking sockets, for language runtimes whose socket API is synchronous (Python, Ruby, …).
//!
//! Node's sockets are event driven: the kernel posts `conn`/`sockData` messages to the worker. A
//! runtime that sits in a blocking `accept()` or `recv()` never returns to its event loop to
//! receive those. Here the kernel queues connections and buffers bytes instead, and only
//! [`Kernel::blocking_poll`] waits (as a deferred syscall, the worker sleeps in `Atomics.wait`).
//! Everything else answers at once, with `EAGAIN` when there is nothing to return.

use super::net::{NativeSock, Owner};
use super::{Kernel, Pid};
use crate::errno::{Errno, SysResult};
use futures::future::LocalBoxFuture;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

/// Ports with a pending connection, and sockets with bytes (or EOF) to read.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Ready {
    pub ports: Vec<u16>,
    pub socks: Vec<u32>,
}

impl Ready {
    fn is_empty(&self) -> bool {
        self.ports.is_empty() && self.socks.is_empty()
    }
}

impl Kernel {
    pub fn blocking_listen(&self, pid: Pid, port: u16) -> SysResult<u16> {
        let port = self.net_listen(pid, port)?;
        self.0.net.borrow_mut().accept_queues.insert(port, Default::default());
        Ok(port)
    }

    /// Next pending connection of `port`: its socket id and the client's port.
    pub fn blocking_accept(&self, pid: Pid, port: u16) -> SysResult<(u32, u16)> {
        let mut net = self.0.net.borrow_mut();
        if net.listeners.get(&port).is_none_or(|o| o.0 != pid) {
            return Err(Errno::EINVAL);
        }
        net.accept_queues.get_mut(&port).ok_or(Errno::EINVAL)?.pop_front().ok_or(Errno::EAGAIN)
    }

    pub fn blocking_connect(&self, pid: Pid, port: u16) -> SysResult<u32> {
        let sock = self.net_connect(Owner::Blocking(pid, self.0.cur_chan.get()), port)?;
        self.0.net.borrow_mut().natives.insert(sock, NativeSock::default());
        Ok(sock)
    }

    /// Up to `len` buffered bytes; empty at end of stream, `EAGAIN` when none have arrived yet.
    pub fn blocking_recv(&self, sock: u32, len: usize, peek: bool) -> SysResult<Vec<u8>> {
        let mut net = self.0.net.borrow_mut();
        let ns = net.natives.get_mut(&sock).ok_or(Errno::EBADF)?;
        if ns.buf.is_empty() {
            return if ns.closed { Ok(Vec::new()) } else { Err(Errno::EAGAIN) };
        }
        let n = len.min(ns.buf.len());
        Ok(if peek { ns.buf[..n].to_vec() } else { ns.buf.drain(..n).collect() })
    }

    pub fn blocking_send(&self, sock: u32, data: Vec<u8>) -> SysResult<usize> {
        if !self.0.net.borrow().natives.contains_key(&sock) {
            return Err(Errno::EBADF);
        }
        let n = data.len();
        if !self.net_is_open(sock) {
            return Err(Errno::EPIPE);
        }
        self.net_send(sock, data);
        Ok(n)
    }

    pub fn blocking_close(&self, sock: u32) {
        self.0.net.borrow_mut().natives.remove(&sock);
        self.net_close(sock);
    }

    fn blocking_ready(&self, ports: &[u16], socks: &[u32]) -> Ready {
        let net = self.0.net.borrow();
        Ready {
            // A closed listener or socket counts as ready, so that using it reports the error.
            ports: ports.iter().copied().filter(|p| net.accept_queues.get(p).is_none_or(|q| !q.is_empty())).collect(),
            socks: socks
                .iter()
                .copied()
                .filter(|s| net.natives.get(s).is_none_or(|n| n.closed || !n.buf.is_empty()))
                .collect(),
        }
    }

    /// Resolves once any port or socket is ready, or after `timeout` ms (`None` = no limit).
    pub fn blocking_poll(&self, ports: Vec<u16>, socks: Vec<u32>, timeout: Option<f64>) -> BlockingPoll {
        let sleep = timeout.map(|ms| self.0.host.sleep(ms.max(0.0)));
        BlockingPoll { k: self.clone(), ports, socks, sleep }
    }

    /// Something a blocked runtime may be waiting for happened.
    pub(super) fn wake_blocking(&self) {
        let wakers = std::mem::take(&mut self.0.net.borrow_mut().blocking_wakers);
        for w in wakers {
            w.wake();
        }
    }
}

pub struct BlockingPoll {
    k: Kernel,
    ports: Vec<u16>,
    socks: Vec<u32>,
    sleep: Option<LocalBoxFuture<'static, ()>>,
}

impl Future for BlockingPoll {
    type Output = Ready;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Ready> {
        let ready = self.k.blocking_ready(&self.ports, &self.socks);
        if !ready.is_empty() {
            return Poll::Ready(ready);
        }
        if self.sleep.as_mut().is_some_and(|s| s.as_mut().poll(cx).is_ready()) {
            return Poll::Ready(ready);
        }
        self.k.0.net.borrow_mut().blocking_wakers.push(cx.waker().clone());
        Poll::Pending
    }
}
