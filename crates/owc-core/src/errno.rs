//! POSIX-style error codes, mirrored to the `code`/`errno` values Node.js exposes.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Errno {
    ENOENT,
    EEXIST,
    ENOTDIR,
    EISDIR,
    ENOTEMPTY,
    EINVAL,
    EBADF,
    ELOOP,
    EACCES,
    EPERM,
    EXDEV,
    EBUSY,
    EADDRINUSE,
    ECONNREFUSED,
    ECONNRESET,
    ENOSYS,
    ESRCH,
    ECHILD,
    EPIPE,
    ENOEXEC,
    ENAMETOOLONG,
    EAGAIN,
    EIO,
}

impl Errno {
    pub fn code(self) -> &'static str {
        use Errno::*;
        match self {
            ENOENT => "ENOENT",
            EEXIST => "EEXIST",
            ENOTDIR => "ENOTDIR",
            EISDIR => "EISDIR",
            ENOTEMPTY => "ENOTEMPTY",
            EINVAL => "EINVAL",
            EBADF => "EBADF",
            ELOOP => "ELOOP",
            EACCES => "EACCES",
            EPERM => "EPERM",
            EXDEV => "EXDEV",
            EBUSY => "EBUSY",
            EADDRINUSE => "EADDRINUSE",
            ECONNREFUSED => "ECONNREFUSED",
            ECONNRESET => "ECONNRESET",
            ENOSYS => "ENOSYS",
            ESRCH => "ESRCH",
            ECHILD => "ECHILD",
            EPIPE => "EPIPE",
            ENOEXEC => "ENOEXEC",
            ENAMETOOLONG => "ENAMETOOLONG",
            EAGAIN => "EAGAIN",
            EIO => "EIO",
        }
    }

    /// Negative errno as reported by libuv on Linux.
    pub fn errno(self) -> i32 {
        use Errno::*;
        -(match self {
            EPERM => 1,
            ENOENT => 2,
            ESRCH => 3,
            EIO => 5,
            ENOEXEC => 8,
            EBADF => 9,
            ECHILD => 10,
            EAGAIN => 11,
            EACCES => 13,
            EBUSY => 16,
            EEXIST => 17,
            EXDEV => 18,
            ENOTDIR => 20,
            EISDIR => 21,
            EINVAL => 22,
            EPIPE => 32,
            ENAMETOOLONG => 36,
            ENOSYS => 38,
            ENOTEMPTY => 39,
            ELOOP => 40,
            EADDRINUSE => 98,
            ECONNRESET => 104,
            ECONNREFUSED => 111,
        })
    }

    pub fn description(self) -> &'static str {
        use Errno::*;
        match self {
            ENOENT => "no such file or directory",
            EEXIST => "file already exists",
            ENOTDIR => "not a directory",
            EISDIR => "illegal operation on a directory",
            ENOTEMPTY => "directory not empty",
            EINVAL => "invalid argument",
            EBADF => "bad file descriptor",
            ELOOP => "too many symbolic links encountered",
            EACCES => "permission denied",
            EPERM => "operation not permitted",
            EXDEV => "cross-device link not permitted",
            EBUSY => "resource busy or locked",
            EADDRINUSE => "address already in use",
            ECONNREFUSED => "connection refused",
            ECONNRESET => "connection reset by peer",
            ENOSYS => "function not implemented",
            ESRCH => "no such process",
            ECHILD => "no child processes",
            EPIPE => "broken pipe",
            ENOEXEC => "exec format error",
            ENAMETOOLONG => "name too long",
            EAGAIN => "resource temporarily unavailable",
            EIO => "i/o error",
        }
    }
}

impl fmt::Display for Errno {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code(), self.description())
    }
}

impl std::error::Error for Errno {}

pub type SysResult<T> = Result<T, Errno>;
