// Browser-compatible implementation of Node.js `os` with static values for a
// Linux x64 container.

const errno = {
  __proto__: null,
  E2BIG: 7,
  EACCES: 13,
  EADDRINUSE: 98,
  EADDRNOTAVAIL: 99,
  EAFNOSUPPORT: 97,
  EAGAIN: 11,
  EALREADY: 114,
  EBADF: 9,
  EBADMSG: 74,
  EBUSY: 16,
  ECANCELED: 125,
  ECHILD: 10,
  ECONNABORTED: 103,
  ECONNREFUSED: 111,
  ECONNRESET: 104,
  EDEADLK: 35,
  EDESTADDRREQ: 89,
  EDOM: 33,
  EDQUOT: 122,
  EEXIST: 17,
  EFAULT: 14,
  EFBIG: 27,
  EHOSTUNREACH: 113,
  EIDRM: 43,
  EILSEQ: 84,
  EINPROGRESS: 115,
  EINTR: 4,
  EINVAL: 22,
  EIO: 5,
  EISCONN: 106,
  EISDIR: 21,
  ELOOP: 40,
  EMFILE: 24,
  EMLINK: 31,
  EMSGSIZE: 90,
  EMULTIHOP: 72,
  ENAMETOOLONG: 36,
  ENETDOWN: 100,
  ENETRESET: 102,
  ENETUNREACH: 101,
  ENFILE: 23,
  ENOBUFS: 105,
  ENODATA: 61,
  ENODEV: 19,
  ENOENT: 2,
  ENOEXEC: 8,
  ENOLCK: 37,
  ENOLINK: 67,
  ENOMEM: 12,
  ENOMSG: 42,
  ENOPROTOOPT: 92,
  ENOSPC: 28,
  ENOSR: 63,
  ENOSTR: 60,
  ENOSYS: 38,
  ENOTCONN: 107,
  ENOTDIR: 20,
  ENOTEMPTY: 39,
  ENOTSOCK: 88,
  ENOTSUP: 95,
  ENOTTY: 25,
  ENXIO: 6,
  EOPNOTSUPP: 95,
  EOVERFLOW: 75,
  EPERM: 1,
  EPIPE: 32,
  EPROTO: 71,
  EPROTONOSUPPORT: 93,
  EPROTOTYPE: 91,
  ERANGE: 34,
  EROFS: 30,
  ESPIPE: 29,
  ESRCH: 3,
  ESTALE: 116,
  ETIME: 62,
  ETIMEDOUT: 110,
  ETXTBSY: 26,
  EWOULDBLOCK: 11,
  EXDEV: 18,
};

const signals = {
  __proto__: null,
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGIOT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGCHLD: 17,
  SIGSTKFLT: 16,
  SIGCONT: 18,
  SIGSTOP: 19,
  SIGTSTP: 20,
  SIGTTIN: 21,
  SIGTTOU: 22,
  SIGURG: 23,
  SIGXCPU: 24,
  SIGXFSZ: 25,
  SIGVTALRM: 26,
  SIGPROF: 27,
  SIGWINCH: 28,
  SIGIO: 29,
  SIGPOLL: 29,
  SIGPWR: 30,
  SIGSYS: 31,
};

const priority = {
  __proto__: null,
  PRIORITY_LOW: 19,
  PRIORITY_BELOW_NORMAL: 10,
  PRIORITY_NORMAL: 0,
  PRIORITY_ABOVE_NORMAL: -7,
  PRIORITY_HIGH: -14,
  PRIORITY_HIGHEST: -20,
};

const dlopen = {
  __proto__: null,
  RTLD_LAZY: 1,
  RTLD_NOW: 2,
  RTLD_GLOBAL: 256,
  RTLD_LOCAL: 0,
  RTLD_DEEPBIND: 8,
};

export const constants = {
  __proto__: null,
  UV_UDP_REUSEADDR: 4,
  dlopen,
  errno,
  signals,
  priority,
};

export const EOL = '\n';
export const devNull = '/dev/null';

const proc = () => globalThis.process;
const env = () => (proc() && proc().env) || {};
const nav = () => globalThis.navigator;
const START = Date.now();

function makeErr(code, message, Ctor = TypeError) {
  const e = new Ctor(message);
  e.code = code;
  return e;
}

export function arch() {
  const a = proc()?.arch;
  return typeof a === 'string' ? a : 'x64';
}

export function platform() {
  const p = proc()?.platform;
  return typeof p === 'string' ? p : 'linux';
}

export function type() {
  return 'Linux';
}

export function release() {
  return '6.1.0-openwebcontainer';
}

export function version() {
  return '#1 SMP PREEMPT_DYNAMIC OpenWebContainer';
}

export function machine() {
  return 'x86_64';
}

export function hostname() {
  return 'openwebcontainer';
}

export function homedir() {
  return env().HOME || '/home';
}

export function tmpdir() {
  const e = env();
  let path = e.TMPDIR || e.TMP || e.TEMP || '/tmp';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

export function endianness() {
  return 'LE';
}

function cpuCount() {
  const n = nav()?.hardwareConcurrency;
  return typeof n === 'number' && n > 0 ? n : 4;
}

export function availableParallelism() {
  return cpuCount();
}

export function cpus() {
  const n = cpuCount();
  const up = Math.floor(uptime() * 100);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      model: 'Virtual CPU',
      speed: 2400,
      times: {
        user: Math.floor(up * 0.1) * 10,
        nice: 0,
        sys: Math.floor(up * 0.05) * 10,
        idle: Math.floor(up * 0.85) * 10,
        irq: 0,
      },
    });
  }
  return out;
}

export function totalmem() {
  const gb = nav()?.deviceMemory;
  return (typeof gb === 'number' && gb > 0 ? gb : 4) * 1024 * 1024 * 1024;
}

export function freemem() {
  let used = 0;
  try {
    const m = globalThis.performance?.memory;
    if (m && typeof m.usedJSHeapSize === 'number') used = m.usedJSHeapSize;
  } catch {
    // ignore
  }
  const total = totalmem();
  return Math.max(0, Math.floor(total / 2) - used);
}

export function uptime() {
  return (Date.now() - START) / 1000 + 1;
}

export function loadavg() {
  return [0, 0, 0];
}

export function networkInterfaces() {
  return {
    lo: [
      {
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '127.0.0.1/8',
      },
      {
        address: '::1',
        netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
        family: 'IPv6',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '::1/128',
        scopeid: 0,
      },
    ],
  };
}

export function userInfo(options) {
  const p = proc();
  const e = env();
  const uid = typeof p?.getuid === 'function' ? p.getuid() : 1000;
  const gid = typeof p?.getgid === 'function' ? p.getgid() : 1000;
  const username = e.USER || e.LOGNAME || 'user';
  const info = {
    uid,
    gid,
    username,
    homedir: homedir(),
    shell: e.SHELL || '/bin/sh',
  };
  if (options && options.encoding === 'buffer') {
    const enc = new TextEncoder();
    info.username = enc.encode(info.username);
    info.homedir = enc.encode(info.homedir);
    info.shell = enc.encode(info.shell);
  }
  return info;
}

const priorities = new Map();

function validatePid(pid) {
  if (pid === undefined) return 0;
  if (typeof pid !== 'number' || !Number.isInteger(pid)) {
    throw makeErr('ERR_INVALID_ARG_TYPE', `The "pid" argument must be of type number. Received ${typeof pid}`);
  }
  return pid;
}

export function getPriority(pid) {
  pid = validatePid(pid);
  return priorities.get(pid) ?? 0;
}

export function setPriority(pid, priority) {
  if (priority === undefined) {
    priority = pid;
    pid = 0;
  }
  pid = validatePid(pid);
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < -20 || priority > 19) {
    throw makeErr('ERR_OUT_OF_RANGE',
      `The value of "priority" is out of range. It must be >= -20 && <= 19. Received ${priority}`, RangeError);
  }
  priorities.set(pid, priority);
}

for (const fn of [arch, platform, type, release, version, machine, hostname, homedir,
  tmpdir, endianness, totalmem, freemem, uptime, availableParallelism]) {
  Object.defineProperty(fn, Symbol.toPrimitive, {
    value: () => fn(),
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

const os = {
  arch,
  availableParallelism,
  cpus,
  endianness,
  freemem,
  getPriority,
  homedir,
  hostname,
  loadavg,
  networkInterfaces,
  platform,
  release,
  setPriority,
  tmpdir,
  totalmem,
  type,
  userInfo,
  uptime,
  version,
  machine,
  constants,
  EOL,
  devNull,
};

export default os;
