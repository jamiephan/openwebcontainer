// Python's fds 0-2 and /dev/tty on the process' own stdin, stdout and stderr, so terminals keep their size,
// raw mode and line editing.
import fs from 'node:fs';
import process from 'node:process';

/** Output is posted to the kernel without waiting; every so many bytes a write waits for its result. */
const SYNC_EVERY = 1 << 16;

export function installStdio(em) {
  const { FS, ERRNO_CODES } = em;
  let raw = false;
  let unsynced = 0;

  const attempt = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (!e.code) throw e;
      throw new FS.ErrnoError(ERRNO_CODES[e.code] ?? ERRNO_CODES.EIO);
    }
  };

  // termios flags of a Linux terminal: ICANON | ECHO | ISIG … when cooked
  const ICANON = 2;
  const cc = [3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, ...new Array(16).fill(0)];
  let termios = { c_iflag: 25856, c_oflag: 5, c_cflag: 191, c_lflag: 35387, c_cc: cc };
  const ttyOps = {
    ioctl_tcgets: () => termios,
    ioctl_tcsets(_tty, _op, t) {
      termios = { ...t };
      const want = !(t.c_lflag & ICANON);
      if (want !== raw) process.stdin.setRawMode(want);
      raw = want;
      return 0;
    },
    ioctl_tiocgwinsz() {
      const out = process.stdout.isTTY ? process.stdout : process.stderr;
      return [out.rows ?? 24, out.columns ?? 80];
    },
    fsync() {},
  };

  const read = (_stream, buffer, offset, length) => attempt(() => fs.readSync(0, new Uint8Array(buffer.buffer), buffer.byteOffset + offset, length, null));
  const write = (fd) => (_stream, buffer, offset, length) => {
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
    unsynced += length;
    if (unsynced < SYNC_EVERY) (fd === 1 ? process.stdout : process.stderr).write(bytes);
    else {
      // Reports a closed pipe (`python x.py | head`) and keeps output from piling up.
      attempt(() => fs.writeSync(fd, bytes));
      unsynced = 0;
    }
    return length;
  };
  const isTTY = [!!process.stdin.isTTY, !!process.stdout.isTTY, !!process.stderr.isTTY];
  const device = (minor, tty, ops) => {
    const dev = FS.makedev(64, minor);
    FS.registerDevice(dev, {
      open(stream) {
        if (tty) stream.tty = { ops: ttyOps };
        stream.seekable = false;
      },
      close() {},
      poll: () => 1 | 4,
      ...ops,
    });
    return dev;
  };

  FS.createStandardStreams = () => {
    const names = ['stdin', 'stdout', 'stderr'];
    names.forEach((name, i) => FS.mkdev(`/dev/${name}`, device(i, isTTY[i], i ? { write: write(i) } : { read })));
    const out = isTTY[1] ? 1 : 2;
    FS.registerDevice(FS.makedev(5, 0), {
      open(stream) {
        if (!isTTY[0] || !isTTY[out]) throw new FS.ErrnoError(ERRNO_CODES.ENXIO);
        stream.tty = { ops: ttyOps };
        stream.seekable = false;
      },
      close() {},
      poll: () => 1 | 4,
      read,
      write: write(out),
    });
    names.forEach((name, i) => FS.open(`/dev/${name}`, i ? 1 : 0));
  };
  return { resetTty: () => raw && process.stdin.setRawMode(false) };
}
