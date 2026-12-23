// node:util — browser/worker implementation (Node 20 API surface).
import {
  inspect,
  format,
  formatWithOptions,
  stripVTControlCharacters,
  customInspectSymbol,
} from './_inspect.js';
import types from './util-types.js';
import { isDeepStrictEqual as _isDeepStrictEqual, isPartialStrictEqual as _isPartialStrictEqual } from './_comparisons.js';
import { debounce, throttle } from './_debounce_throttle.js';
import { myersDiff } from './assert.js';
import os from './os.js';
import { MIMEType, MIMEParams } from './_mime.js';

const proc = () => globalThis.process;

// ---------------------------------------------------------------------------
// Node-style errors
function determineSpecificType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const type = typeof value;
  switch (type) {
    case 'bigint': return `type bigint (${value}n)`;
    case 'number':
      if (value === 0) return 1 / value === -Infinity ? 'type number (-0)' : 'type number (0)';
      if (value !== value) return 'type number (NaN)';
      if (value === Infinity) return 'type number (Infinity)';
      if (value === -Infinity) return 'type number (-Infinity)';
      return `type number (${value})`;
    case 'boolean': return value ? 'type boolean (true)' : 'type boolean (false)';
    case 'symbol': return `type symbol (${String(value)})`;
    case 'function': return `function ${value.name}`;
    case 'object':
      if (value.constructor && 'name' in value.constructor) return `an instance of ${value.constructor.name}`;
      return `${inspect(value, { depth: -1 })}`;
    case 'string':
      if (value.length > 28) value = `${value.slice(0, 25)}...`;
      if (value.indexOf("'") === -1) return `type string ('${value}')`;
      return `type string (${JSON.stringify(value)})`;
    default: {
      let s = inspect(value, { colors: false });
      if (s.length > 28) s = `${s.slice(0, 25)}...`;
      return `type ${type} (${s})`;
    }
  }
}

const kTypes = ['string', 'function', 'number', 'object', 'Function', 'Object', 'boolean', 'bigint', 'symbol'];
function formatExpected(expected) {
  if (!Array.isArray(expected)) expected = [expected];
  const typesList = [];
  const instances = [];
  const other = [];
  for (const value of expected) {
    if (kTypes.includes(value)) typesList.push(value.toLowerCase());
    else if (/^[A-Z][a-zA-Z0-9]*$/.test(value)) instances.push(value);
    else other.push(value);
  }
  if (instances.length > 0) {
    const pos = typesList.indexOf('object');
    if (pos !== -1) { typesList.splice(pos, 1); instances.push('Object'); }
  }
  const list = (arr, sep = 'or') => (arr.length <= 2 ? arr.join(` ${sep} `)
    : `${arr.slice(0, -1).join(', ')}, ${sep} ${arr[arr.length - 1]}`);
  let msg = '';
  if (typesList.length > 0) {
    msg += `${typesList.length > 1 ? 'one of type' : 'of type'} ${list(typesList)}`;
    if (instances.length > 0 || other.length > 0) msg += ' or ';
  }
  if (instances.length > 0) {
    msg += `an instance of ${list(instances)}`;
    if (other.length > 0) msg += ' or ';
  }
  if (other.length > 0) {
    if (other.length > 1) msg += `one of ${list(other)}`;
    else {
      if (other[0].toLowerCase() !== other[0]) msg += 'an ';
      msg += `${other[0]}`;
    }
  }
  return msg;
}

function nodeError(Base, code, message) {
  const err = new Base(message);
  Object.defineProperty(err, 'toString', {
    value() { return `${this.name} [${code}]: ${this.message}`; },
    enumerable: false, writable: true, configurable: true,
  });
  err.code = code;
  return err;
}
function invalidArgType(name, expected, actual) {
  const kind = name.endsWith(' argument') ? '' : (name.includes('.') ? 'property' : 'argument');
  const label = kind ? `"${name}" ${kind}` : name;
  return nodeError(TypeError, 'ERR_INVALID_ARG_TYPE',
    `The ${label} must be ${formatExpected(expected)}. Received ${determineSpecificType(actual)}`);
}
function invalidArgValue(name, value, reason = 'is invalid') {
  let inspected = inspect(value);
  if (inspected.length > 128) inspected = `${inspected.slice(0, 128)}...`;
  const type = name.includes('.') ? 'property' : 'argument';
  return nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The ${type} '${name}' ${reason}. Received ${inspected}`);
}
function outOfRange(name, range, received) {
  return nodeError(RangeError, 'ERR_OUT_OF_RANGE',
    `The value of "${name}" is out of range. It must be ${range}. Received ${typeof received === 'number' ? addNumSep(received) : inspect(received)}`);
}
function addNumSep(n) {
  if (!Number.isInteger(n) || Math.abs(n) < 1000) return String(n);
  let s = String(n); let res = ''; let i = s.length; const start = s[0] === '-' ? 1 : 0;
  for (; i >= start + 4; i -= 3) res = `_${s.slice(i - 3, i)}${res}`;
  return `${s.slice(0, i)}${res}`;
}
const validateFunction = (v, name) => { if (typeof v !== 'function') throw invalidArgType(name, 'Function', v); };
const validateString = (v, name) => { if (typeof v !== 'string') throw invalidArgType(name, 'string', v); };
const validateBoolean = (v, name) => { if (typeof v !== 'boolean') throw invalidArgType(name, 'boolean', v); };
const validateNumber = (v, name) => { if (typeof v !== 'number') throw invalidArgType(name, 'number', v); };
const validateObject = (v, name) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw invalidArgType(name, 'Object', v);
};
const validateArray = (v, name) => { if (!Array.isArray(v)) throw invalidArgType(name, 'Array', v); };

export const codes = { invalidArgType, invalidArgValue, outOfRange };

// ---------------------------------------------------------------------------
// Legacy type checks. Node 23 removed util.isBoolean() & co. (DEP0044–DEP0058) from the public
// object; they stay as named exports for internal use. util.isArray remains (deprecated).
export function isArray(arg) { return Array.isArray(arg); }
export function isBoolean(arg) { return typeof arg === 'boolean'; }
export function isNull(arg) { return arg === null; }
export function isNullOrUndefined(arg) { return arg === null || arg === undefined; }
export function isNumber(arg) { return typeof arg === 'number'; }
export function isString(arg) { return typeof arg === 'string'; }
export function isSymbol(arg) { return typeof arg === 'symbol'; }
export function isUndefined(arg) { return arg === undefined; }
export function isObject(arg) { return arg !== null && typeof arg === 'object'; }
export function isError(e) {
  return Object.prototype.toString.call(e) === '[object Error]' || e instanceof Error;
}
export function isFunction(arg) { return typeof arg === 'function'; }
export function isPrimitive(arg) {
  return arg === null || (typeof arg !== 'object' && typeof arg !== 'function');
}
export const isRegExp = types.isRegExp;
export const isDate = types.isDate;
export function isBuffer(b) {
  const B = globalThis.Buffer;
  if (B && typeof B.isBuffer === 'function') {
    try { if (B.isBuffer(b)) return true; } catch { /* ignore */ }
  }
  if (!types.isUint8Array(b)) return false;
  const C = b.constructor;
  return typeof C === 'function' && C.name === 'Buffer' && typeof C.isBuffer === 'function' && C.isBuffer(b) === true;
}

export function isDeepStrictEqual(a, b, skipPrototype) {
  return _isDeepStrictEqual(a, b, skipPrototype);
}

/** Node 26: `assert.partialDeepStrictEqual` semantics as a predicate. */
export function isPartialDeepStrictEqual(a, b) {
  return _isPartialStrictEqual(a, b);
}

export function markPromiseAsHandled(promise) {
  if (!types.isPromise(promise)) throw invalidArgType('promise', 'Promise', promise);
  promise.then(undefined, () => {});
}

/** 128 + signal number, the shell convention for a process killed by `signalCode`. */
export function convertProcessSignalToExitCode(signalCode) {
  const signals = os.constants.signals;
  if (!Object.prototype.hasOwnProperty.call(signals, signalCode)) {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'signalCode' must be one of: ${Object.keys(signals).map((s) => `'${s}'`).join(', ')}. Received ${inspect(signalCode)}`);
  }
  return 128 + signals[signalCode];
}

/** util.diff(actual, expected): Myers diff of two strings or string arrays (Node 22.15+). */
export function diff(actual, expected) {
  if (actual === expected) return [];
  for (const [v, name] of [[actual, 'actual'], [expected, 'expected']]) {
    if (Array.isArray(v)) {
      v.forEach((x, i) => { if (typeof x !== 'string') throw invalidArgType(`${name}[${i}]`, 'string', x); });
    } else validateString(v, name);
  }
  return myersDiff(actual, expected).reverse();
}

export { debounce, throttle };

// ---------------------------------------------------------------------------
export function inherits(ctor, superCtor) {
  if (ctor === undefined || ctor === null) throw invalidArgType('ctor', 'Function', ctor);
  if (superCtor === undefined || superCtor === null) throw invalidArgType('superCtor', 'Function', superCtor);
  if (superCtor.prototype === undefined) {
    throw invalidArgType('superCtor.prototype', 'Object', superCtor.prototype);
  }
  Object.defineProperty(ctor, 'super_', {
    __proto__: null, value: superCtor, writable: true, configurable: true,
  });
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}

export function _extend(target, source) {
  if (source === null || typeof source !== 'object') return target;
  const keys = Object.keys(source);
  let i = keys.length;
  while (i--) target[keys[i]] = source[keys[i]];
  return target;
}

// ---------------------------------------------------------------------------
// promisify / callbackify
const kCustomPromisifiedSymbol = Symbol.for('nodejs.util.promisify.custom');
// Other built-in modules (fs, dns, child_process...) may set this to an array
// of names to make promisify() resolve with an object of the callback values.
export const customPromisifyArgs = Symbol.for('nodejs.util.promisify.customArgs');

export function promisify(original) {
  validateFunction(original, 'original');
  if (original[kCustomPromisifiedSymbol]) {
    const fn = original[kCustomPromisifiedSymbol];
    validateFunction(fn, 'util.promisify.custom');
    return Object.defineProperty(fn, kCustomPromisifiedSymbol, {
      __proto__: null, value: fn, enumerable: false, writable: false, configurable: true,
    });
  }
  const argumentNames = original[customPromisifyArgs];
  function fn(...args) {
    return new Promise((resolve, reject) => {
      args.push((err, ...values) => {
        if (err) return reject(err);
        if (argumentNames !== undefined && values.length > 1) {
          const obj = {};
          for (let i = 0; i < argumentNames.length; i++) obj[argumentNames[i]] = values[i];
          resolve(obj);
        } else {
          resolve(values[0]);
        }
      });
      Reflect.apply(original, this, args);
    });
  }
  Object.setPrototypeOf(fn, Object.getPrototypeOf(original));
  Object.defineProperty(fn, kCustomPromisifiedSymbol, {
    __proto__: null, value: fn, enumerable: false, writable: false, configurable: true,
  });
  const descriptors = Object.getOwnPropertyDescriptors(original);
  for (const d of Object.values(descriptors)) Object.setPrototypeOf(d, null);
  return Object.defineProperties(fn, descriptors);
}
promisify.custom = kCustomPromisifiedSymbol;

function nextTick(fn, ...args) {
  const p = proc();
  if (p && typeof p.nextTick === 'function') p.nextTick(fn, ...args);
  else queueMicrotask(() => fn(...args));
}

function callbackifyOnRejected(reason, cb) {
  if (!reason) {
    const err = nodeError(Error, 'ERR_FALSY_VALUE_REJECTION', 'Promise was rejected with falsy value');
    err.reason = reason;
    reason = err;
  }
  return cb(reason);
}

export function callbackify(original) {
  validateFunction(original, 'original');
  function callbackified(...args) {
    const maybeCb = args.pop();
    validateFunction(maybeCb, 'last argument');
    const cb = maybeCb.bind(this);
    Reflect.apply(original, this, args)
      .then((ret) => nextTick(cb, null, ret),
        (rej) => nextTick(callbackifyOnRejected, rej, cb));
  }
  const descriptors = Object.getOwnPropertyDescriptors(original);
  if (typeof descriptors.length.value === 'number') descriptors.length.value++;
  if (typeof descriptors.name.value === 'string') descriptors.name.value += 'Callbackified';
  for (const d of Object.values(descriptors)) Object.setPrototypeOf(d, null);
  Object.defineProperties(callbackified, descriptors);
  return callbackified;
}

// ---------------------------------------------------------------------------
// deprecate
const codesWarned = new Set();
function emitWarning(msg, type, code, ctor) {
  const p = proc();
  if (p && typeof p.emitWarning === 'function') {
    if (code !== undefined) p.emitWarning(msg, type, code, ctor);
    else p.emitWarning(msg, type, ctor);
  } else if (typeof console !== 'undefined') {
    console.warn(`(node) ${code ? `[${code}] ` : ''}${type}: ${msg}`);
  }
}
export function deprecate(fn, msg, code) {
  if (proc()?.noDeprecation === true) return fn;
  if (code !== undefined) validateString(code, 'code');
  let warned = false;
  function deprecated(...args) {
    if (!warned && proc()?.noDeprecation !== true) {
      warned = true;
      if (code !== undefined) {
        if (!codesWarned.has(code)) {
          emitWarning(msg, 'DeprecationWarning', code, deprecated);
          codesWarned.add(code);
        }
      } else {
        emitWarning(msg, 'DeprecationWarning', undefined, deprecated);
      }
    }
    if (new.target) return Reflect.construct(fn, args, new.target);
    return Reflect.apply(fn, this, args);
  }
  Object.setPrototypeOf(deprecated, fn);
  if (fn.prototype) deprecated.prototype = fn.prototype;
  return deprecated;
}

// ---------------------------------------------------------------------------
// debuglog
let debugImpls;
let testEnabled;
function initializeDebugEnv() {
  debugImpls = { __proto__: null };
  let debugEnv = proc()?.env?.NODE_DEBUG;
  if (debugEnv) {
    debugEnv = debugEnv.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*/g, '.*').replace(/,/g, '$|^');
    const re = new RegExp(`^(${debugEnv})$`, 'i');
    testEnabled = (str) => re.exec(str) !== null;
  } else {
    testEnabled = () => false;
  }
}
function noop() {}
function shouldColorize(stream) {
  const p = proc();
  if (p?.env?.FORCE_COLOR !== undefined) {
    const fc = p.env.FORCE_COLOR;
    return fc === '' || fc === 'true' || (Number(fc) > 0);
  }
  if (p?.env?.NO_COLOR !== undefined || p?.env?.NODE_DISABLE_COLORS !== undefined) return false;
  if (!stream?.isTTY) return false;
  return typeof stream.getColorDepth === 'function' ? stream.getColorDepth() > 2 : true;
}
function debuglogImpl(enabled, set) {
  if (debugImpls[set] === undefined) {
    if (enabled) {
      const pid = proc()?.pid ?? 1;
      debugImpls[set] = function debug(...args) {
        const stderr = proc()?.stderr;
        const colors = shouldColorize(stderr);
        const msg = formatWithOptions({ colors }, ...args);
        const coloredPID = inspect(pid, { colors });
        const line = format('%s %s: %s\n', set, coloredPID, msg);
        if (stderr && typeof stderr.write === 'function') stderr.write(line);
        else console.error(line.slice(0, -1));
      };
    } else {
      debugImpls[set] = noop;
    }
  }
  return debugImpls[set];
}
export function debuglog(set, cb) {
  function init() {
    if (debugImpls === undefined) initializeDebugEnv();
    set = String(set).toUpperCase();
    enabled = testEnabled(set);
  }
  let debug = (...args) => {
    init();
    debug = debuglogImpl(enabled, set);
    if (typeof cb === 'function') cb(debug);
    debug(...args);
  };
  let enabled;
  let test = () => {
    init();
    test = () => enabled;
    return enabled;
  };
  const logger = (...args) => debug(...args);
  Object.defineProperty(logger, 'enabled', {
    __proto__: null, get() { return test(); }, configurable: true, enumerable: true,
  });
  return logger;
}
export const debug = debuglog;

// ---------------------------------------------------------------------------
// System errors (libuv, Linux)
const uvErrors = [
  [-7, 'E2BIG', 'argument list too long'],
  [-13, 'EACCES', 'permission denied'],
  [-98, 'EADDRINUSE', 'address already in use'],
  [-99, 'EADDRNOTAVAIL', 'address not available'],
  [-97, 'EAFNOSUPPORT', 'address family not supported'],
  [-11, 'EAGAIN', 'resource temporarily unavailable'],
  [-3000, 'EAI_ADDRFAMILY', 'address family not supported'],
  [-3001, 'EAI_AGAIN', 'temporary failure'],
  [-3002, 'EAI_BADFLAGS', 'bad ai_flags value'],
  [-3013, 'EAI_BADHINTS', 'invalid value for hints'],
  [-3003, 'EAI_CANCELED', 'request canceled'],
  [-3004, 'EAI_FAIL', 'permanent failure'],
  [-3005, 'EAI_FAMILY', 'ai_family not supported'],
  [-3006, 'EAI_MEMORY', 'out of memory'],
  [-3007, 'EAI_NODATA', 'no address'],
  [-3008, 'EAI_NONAME', 'unknown node or service'],
  [-3009, 'EAI_OVERFLOW', 'argument buffer overflow'],
  [-3014, 'EAI_PROTOCOL', 'resolved protocol is unknown'],
  [-3010, 'EAI_SERVICE', 'service not available for socket type'],
  [-3011, 'EAI_SOCKTYPE', 'socket type not supported'],
  [-114, 'EALREADY', 'connection already in progress'],
  [-9, 'EBADF', 'bad file descriptor'],
  [-16, 'EBUSY', 'resource busy or locked'],
  [-125, 'ECANCELED', 'operation canceled'],
  [-4080, 'ECHARSET', 'invalid Unicode character'],
  [-103, 'ECONNABORTED', 'software caused connection abort'],
  [-111, 'ECONNREFUSED', 'connection refused'],
  [-104, 'ECONNRESET', 'connection reset by peer'],
  [-89, 'EDESTADDRREQ', 'destination address required'],
  [-17, 'EEXIST', 'file already exists'],
  [-14, 'EFAULT', 'bad address in system call argument'],
  [-27, 'EFBIG', 'file too large'],
  [-113, 'EHOSTUNREACH', 'host is unreachable'],
  [-4, 'EINTR', 'interrupted system call'],
  [-22, 'EINVAL', 'invalid argument'],
  [-5, 'EIO', 'i/o error'],
  [-106, 'EISCONN', 'socket is already connected'],
  [-21, 'EISDIR', 'illegal operation on a directory'],
  [-40, 'ELOOP', 'too many symbolic links encountered'],
  [-24, 'EMFILE', 'too many open files'],
  [-90, 'EMSGSIZE', 'message too long'],
  [-36, 'ENAMETOOLONG', 'name too long'],
  [-100, 'ENETDOWN', 'network is down'],
  [-101, 'ENETUNREACH', 'network is unreachable'],
  [-23, 'ENFILE', 'file table overflow'],
  [-105, 'ENOBUFS', 'no buffer space available'],
  [-19, 'ENODEV', 'no such device'],
  [-2, 'ENOENT', 'no such file or directory'],
  [-12, 'ENOMEM', 'not enough memory'],
  [-64, 'ENONET', 'machine is not on the network'],
  [-92, 'ENOPROTOOPT', 'protocol not available'],
  [-28, 'ENOSPC', 'no space left on device'],
  [-38, 'ENOSYS', 'function not implemented'],
  [-107, 'ENOTCONN', 'socket is not connected'],
  [-20, 'ENOTDIR', 'not a directory'],
  [-39, 'ENOTEMPTY', 'directory not empty'],
  [-88, 'ENOTSOCK', 'socket operation on non-socket'],
  [-95, 'ENOTSUP', 'operation not supported on socket'],
  [-75, 'EOVERFLOW', 'value too large for defined data type'],
  [-1, 'EPERM', 'operation not permitted'],
  [-32, 'EPIPE', 'broken pipe'],
  [-71, 'EPROTO', 'protocol error'],
  [-93, 'EPROTONOSUPPORT', 'protocol not supported'],
  [-91, 'EPROTOTYPE', 'protocol wrong type for socket'],
  [-34, 'ERANGE', 'result too large'],
  [-30, 'EROFS', 'read-only file system'],
  [-108, 'ESHUTDOWN', 'cannot send after transport endpoint shutdown'],
  [-29, 'ESPIPE', 'invalid seek'],
  [-3, 'ESRCH', 'no such process'],
  [-110, 'ETIMEDOUT', 'connection timed out'],
  [-26, 'ETXTBSY', 'text file is busy'],
  [-18, 'EXDEV', 'cross-device link not permitted'],
  [-4094, 'UNKNOWN', 'unknown error'],
  [-4095, 'EOF', 'end of file'],
  [-6, 'ENXIO', 'no such device or address'],
  [-31, 'EMLINK', 'too many links'],
  [-112, 'EHOSTDOWN', 'host is down'],
  [-121, 'EREMOTEIO', 'remote I/O error'],
  [-25, 'ENOTTY', 'inappropriate ioctl for device'],
  [-4028, 'EFTYPE', 'inappropriate file type or format'],
  [-84, 'EILSEQ', 'illegal byte sequence'],
  [-94, 'ESOCKTNOSUPPORT', 'socket type not supported'],
  [-61, 'ENODATA', 'no data available'],
  [-49, 'EUNATCH', 'protocol driver not attached'],
  [-8, 'ENOEXEC', 'exec format error'],
];
let uvErrMap;
export function getSystemErrorMap() {
  if (uvErrMap === undefined) {
    uvErrMap = new Map();
    for (const [errno, name, message] of uvErrors) uvErrMap.set(errno, [name, message]);
  }
  return uvErrMap;
}
function checkErrno(err) {
  validateNumber(err, 'err');
  if (err >= 0 || !Number.isSafeInteger(err)) throw outOfRange('err', 'a negative integer', err);
}
export function getSystemErrorName(err) {
  checkErrno(err);
  const entry = getSystemErrorMap().get(err);
  return entry ? entry[0] : `Unknown system error ${err}`;
}
export function getSystemErrorMessage(err) {
  checkErrno(err);
  const entry = getSystemErrorMap().get(err);
  return entry ? entry[1] : `Unknown system error ${err}`;
}

export function _errnoException(err, syscall, original) {
  const name = getSystemErrorName(err);
  const message = original ? `${syscall} ${name} ${original}` : `${syscall} ${name}`;
  const ex = new Error(message);
  ex.errno = err;
  ex.code = name;
  ex.syscall = syscall;
  return ex;
}

export function _exceptionWithHostPort(err, syscall, address, port, additional) {
  const code = getSystemErrorName(err);
  let details = '';
  if (port && port > 0) details = ` ${address}:${port}`;
  else if (address) details = ` ${address}`;
  if (additional) details += ` - Local (${additional})`;
  const ex = new Error(`${syscall} ${code}${details}`);
  ex.errno = err;
  ex.code = code;
  ex.syscall = syscall;
  ex.address = address;
  if (port) ex.port = port;
  return ex;
}

// ---------------------------------------------------------------------------
export function toUSVString(input) {
  const str = `${input}`;
  if (typeof str.toWellFormed === 'function') return str.toWellFormed();
  return str.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
}

function escapeStyleCode(code) {
  if (code === undefined) return '';
  return `\u001b[${code}m`;
}

export function styleText(format, text, { validateStream = true, stream } = {}) {
  validateString(text, 'text');
  validateBoolean(validateStream, 'options.validateStream');
  let skipColorize = false;
  if (validateStream) {
    const s = stream ?? proc()?.stdout;
    if (s !== undefined) {
      if (s === null || typeof s !== 'object') {
        throw invalidArgType('stream', ['ReadableStream', 'WritableStream', 'Stream'], s);
      }
      skipColorize = !shouldColorize(s);
    }
  }
  const formatArray = Array.isArray(format) ? format : [format];
  const codes = [];
  for (const key of formatArray) {
    if (key === 'none') continue;
    const formatCodes = inspect.colors[key];
    if (formatCodes == null) {
      const allowed = Object.keys(inspect.colors).map((v) => `'${v}'`).join(', ');
      throw invalidArgValue('format', key, `must be one of: ${allowed}`);
    }
    if (skipColorize) continue;
    codes.push(formatCodes);
  }
  if (skipColorize) return text;
  let openCodes = '';
  for (let i = 0; i < codes.length; i++) openCodes += escapeStyleCode(codes[i][0]);
  let processedText = text;
  if (codes.length > 0) {
    processedText = codes.reduce((t, code) => t.replace(
      new RegExp(`\\u001b\\[${code[1]}m`, 'g'),
      (match, offset) => {
        if (offset + match.length < t.length) {
          if (code[0] === inspect.colors.dim[0] || code[0] === inspect.colors.bold[0]) {
            return `${match}${escapeStyleCode(code[0])}`;
          }
          return escapeStyleCode(code[0]);
        }
        return match;
      }), text);
  }
  let closeCodes = '';
  for (let i = codes.length - 1; i >= 0; i--) closeCodes += escapeStyleCode(codes[i][1]);
  return `${openCodes}${processedText}${closeCodes}`;
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
function timestamp() {
  const d = new Date();
  const t = [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())].join(':');
  return `${d.getDate()} ${months[d.getMonth()]} ${t}`;
}
export function log(...args) {
  console.log('%s - %s', timestamp(), format(...args));
}

// ---------------------------------------------------------------------------
// parseArgs (port of lib/internal/util/parse_args)
function parseArgsError(code, message) {
  return nodeError(TypeError, code, message);
}
const ObjectHasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function objectGetOwn(obj, prop) {
  if (ObjectHasOwn(obj, prop)) return obj[prop];
}
function optionsGetOwn(options, longOption, prop) {
  if (ObjectHasOwn(options, longOption)) return objectGetOwn(options[longOption], prop);
}
const isOptionValue = (value) => value != null;
const isOptionLikeValue = (value) => value != null && value.length > 1 && value.charAt(0) === '-';
const isLoneShortOption = (arg) => arg.length === 2 && arg.charAt(0) === '-' && arg.charAt(1) !== '-';
const isLoneLongOption = (arg) => arg.length > 2 && arg.startsWith('--') && !arg.includes('=', 3);
const isLongOptionAndValue = (arg) => arg.length > 2 && arg.startsWith('--') && arg.includes('=', 3);
function findLongOptionForShort(shortOption, options) {
  const entry = Object.entries(options).find(({ 1: cfg }) => objectGetOwn(cfg, 'short') === shortOption);
  return entry?.[0] ?? shortOption;
}
function isShortOptionGroup(arg, options) {
  if (arg.length <= 2 || arg.charAt(0) !== '-' || arg.charAt(1) === '-') return false;
  const longOption = findLongOptionForShort(arg.charAt(1), options);
  return optionsGetOwn(options, longOption, 'type') !== 'string';
}
function isShortOptionAndValue(arg, options) {
  if (arg.length <= 2 || arg.charAt(0) !== '-' || arg.charAt(1) === '-') return false;
  const longOption = findLongOptionForShort(arg.charAt(1), options);
  return optionsGetOwn(options, longOption, 'type') === 'string';
}
function useDefaultValueOption(longOption, optionConfig, values) {
  return objectGetOwn(optionConfig, 'default') !== undefined && values[longOption] === undefined;
}
function getMainArgs() {
  const p = proc();
  if (!p || !Array.isArray(p.argv)) return [];
  const execArgv = p.execArgv || [];
  if (execArgv.includes('-e') || execArgv.includes('--eval') ||
      execArgv.includes('-p') || execArgv.includes('--print')) {
    return p.argv.slice(1);
  }
  return p.argv.slice(2);
}
function checkOptionLikeValue(token) {
  if (!token.inlineValue && isOptionLikeValue(token.value)) {
    const example = token.rawName.startsWith('--')
      ? `'${token.rawName}=-XYZ'`
      : `'--${token.name}=-XYZ' or '${token.rawName}-XYZ'`;
    const errorMessage = `Option '${token.rawName}' argument is ambiguous.
Did you forget to specify the option argument for '${token.rawName}'?
To specify an option argument starting with a dash use ${example}.`;
    throw parseArgsError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', errorMessage);
  }
}
function unknownOption(option, allowPositionals) {
  const suggestDashDash = allowPositionals ? '. To specify a positional ' +
    "argument starting with a '-', place it at the end of the command after " +
    `'--', as in '-- ${JSON.stringify(option)}` : '';
  return parseArgsError('ERR_PARSE_ARGS_UNKNOWN_OPTION', `Unknown option '${option}'${suggestDashDash}`);
}
function checkOptionUsage(config, token) {
  let tokenName = token.name;
  if (!ObjectHasOwn(config.options, tokenName)) {
    if (config.allowNegative && tokenName.startsWith('no-')) {
      tokenName = tokenName.slice(3);
      if (!ObjectHasOwn(config.options, tokenName) || optionsGetOwn(config.options, tokenName, 'type') !== 'boolean') {
        throw unknownOption(token.rawName, config.allowPositionals);
      }
    } else {
      throw unknownOption(token.rawName, config.allowPositionals);
    }
  }
  const short = optionsGetOwn(config.options, tokenName, 'short');
  const shortAndLong = `${short ? `-${short}, ` : ''}--${tokenName}`;
  const type = optionsGetOwn(config.options, tokenName, 'type');
  if (type === 'string' && typeof token.value !== 'string') {
    throw parseArgsError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', `Option '${shortAndLong} <value>' argument missing`);
  }
  if (type === 'boolean' && token.value != null) {
    throw parseArgsError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', `Option '${shortAndLong}' does not take an argument`);
  }
}
function storeOption(token, options, values, allowNegative) {
  let longOption = token.name;
  let optionValue = token.value;
  if (longOption === '__proto__') return;
  if (allowNegative && longOption.startsWith('no-') && optionValue === undefined) {
    longOption = longOption.slice(3);
    token.name = longOption;
    optionValue = false;
  }
  const newValue = optionValue ?? true;
  if (optionsGetOwn(options, longOption, 'multiple')) {
    if (values[longOption]) values[longOption].push(newValue);
    else values[longOption] = [newValue];
  } else {
    values[longOption] = newValue;
  }
}
function argsToTokens(args, options) {
  const tokens = [];
  let index = -1;
  let groupCount = 0;
  const remainingArgs = args.slice();
  while (remainingArgs.length > 0) {
    const arg = remainingArgs.shift();
    const nextArg = remainingArgs[0];
    if (groupCount > 0) groupCount--;
    else index++;
    if (arg === '--') {
      tokens.push({ kind: 'option-terminator', index });
      for (const a of remainingArgs) tokens.push({ kind: 'positional', index: ++index, value: a });
      break;
    }
    if (isLoneShortOption(arg)) {
      const shortOption = arg.charAt(1);
      const longOption = findLongOptionForShort(shortOption, options);
      let value;
      let inlineValue;
      if (optionsGetOwn(options, longOption, 'type') === 'string' && isOptionValue(nextArg)) {
        value = remainingArgs.shift();
        inlineValue = false;
      }
      tokens.push({ kind: 'option', name: longOption, rawName: arg, index, value, inlineValue });
      if (value != null) ++index;
      continue;
    }
    if (isShortOptionGroup(arg, options)) {
      const expanded = [];
      for (let i = 1; i < arg.length; i++) {
        const shortOption = arg.charAt(i);
        const longOption = findLongOptionForShort(shortOption, options);
        if (optionsGetOwn(options, longOption, 'type') !== 'string' || i === arg.length - 1) {
          expanded.push(`-${shortOption}`);
        } else {
          expanded.push(`-${arg.slice(i)}`);
          break;
        }
      }
      remainingArgs.unshift(...expanded);
      groupCount = expanded.length;
      continue;
    }
    if (isShortOptionAndValue(arg, options)) {
      const shortOption = arg.charAt(1);
      const longOption = findLongOptionForShort(shortOption, options);
      const value = arg.slice(2);
      tokens.push({ kind: 'option', name: longOption, rawName: `-${shortOption}`, index, value, inlineValue: true });
      continue;
    }
    if (isLoneLongOption(arg)) {
      const longOption = arg.slice(2);
      let value;
      let inlineValue;
      if (optionsGetOwn(options, longOption, 'type') === 'string' && isOptionValue(nextArg)) {
        value = remainingArgs.shift();
        inlineValue = false;
      }
      tokens.push({ kind: 'option', name: longOption, rawName: arg, index, value, inlineValue });
      if (value != null) ++index;
      continue;
    }
    if (isLongOptionAndValue(arg)) {
      const equalIndex = arg.indexOf('=');
      const longOption = arg.slice(2, equalIndex);
      const value = arg.slice(equalIndex + 1);
      tokens.push({ kind: 'option', name: longOption, rawName: `--${longOption}`, index, value, inlineValue: true });
      continue;
    }
    tokens.push({ kind: 'positional', index, value: arg });
  }
  return tokens;
}
export function parseArgs(config = {}) {
  const args = objectGetOwn(config, 'args') ?? getMainArgs();
  const strict = objectGetOwn(config, 'strict') ?? true;
  const allowPositionals = objectGetOwn(config, 'allowPositionals') ?? !strict;
  const returnTokens = objectGetOwn(config, 'tokens') ?? false;
  const allowNegative = objectGetOwn(config, 'allowNegative') ?? false;
  const options = objectGetOwn(config, 'options') ?? { __proto__: null };
  const parseConfig = { args, strict, options, allowPositionals, allowNegative };

  validateArray(args, 'args');
  validateBoolean(strict, 'strict');
  validateBoolean(allowPositionals, 'allowPositionals');
  validateBoolean(returnTokens, 'tokens');
  validateBoolean(allowNegative, 'allowNegative');
  validateObject(options, 'options');
  for (const [longOption, optionConfig] of Object.entries(options)) {
    validateObject(optionConfig, `options.${longOption}`);
    const optionType = objectGetOwn(optionConfig, 'type');
    if (optionType !== 'string' && optionType !== 'boolean') {
      throw invalidArgType(`options.${longOption}.type`, "('string|boolean')", optionType);
    }
    if (ObjectHasOwn(optionConfig, 'short')) {
      const shortOption = optionConfig.short;
      validateString(shortOption, `options.${longOption}.short`);
      if (shortOption.length !== 1) {
        throw invalidArgValue(`options.${longOption}.short`, shortOption, 'must be a single character');
      }
    }
    const multipleOption = objectGetOwn(optionConfig, 'multiple');
    if (ObjectHasOwn(optionConfig, 'multiple')) validateBoolean(multipleOption, `options.${longOption}.multiple`);
    const defaultValue = objectGetOwn(optionConfig, 'default');
    if (defaultValue !== undefined) {
      const name = `options.${longOption}.default`;
      const scalar = optionType === 'string' ? validateString : validateBoolean;
      if (multipleOption) {
        validateArray(defaultValue, name);
        defaultValue.forEach((v, i) => scalar(v, `${name}[${i}]`));
      } else {
        scalar(defaultValue, name);
      }
    }
  }

  const tokens = argsToTokens(args, options);
  const result = { values: { __proto__: null }, positionals: [] };
  if (returnTokens) result.tokens = tokens;
  for (const token of tokens) {
    if (token.kind === 'option') {
      if (strict) {
        checkOptionUsage(parseConfig, token);
        checkOptionLikeValue(token);
      }
      storeOption(token, options, result.values, parseConfig.allowNegative);
    } else if (token.kind === 'positional') {
      if (!allowPositionals) {
        throw parseArgsError('ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL',
          `Unexpected argument '${token.value}'. This command does not take positional arguments`);
      }
      result.positionals.push(token.value);
    }
  }
  for (const [longOption, optionConfig] of Object.entries(options)) {
    if (useDefaultValueOption(longOption, optionConfig, result.values) && longOption !== '__proto__') {
      result.values[longOption] = objectGetOwn(optionConfig, 'default');
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// parseEnv (dotenv format)
export function parseEnv(content) {
  validateString(content, 'content');
  const out = {};
  const lines = content.replace(/\r\n?/g, '\n');
  const re = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*("(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|[^\n#]*?)?[ \t]*(?:#[^\n]*)?$/gm;
  let m;
  while ((m = re.exec(lines)) !== null) {
    const key = m[1];
    let value = m[2] ?? '';
    const q = value[0];
    if ((q === '"' || q === "'" || q === '`') && value[value.length - 1] === q && value.length >= 2) {
      value = value.slice(1, -1);
      if (q === '"') value = value.replace(/\\n/g, '\n');
    } else {
      value = value.trim();
    }
    out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
export async function aborted(signal, resource) {
  if (signal === undefined || signal === null || typeof signal !== 'object' || !('aborted' in signal)) {
    throw invalidArgType('signal', 'AbortSignal', signal);
  }
  if (resource === null || (typeof resource !== 'object' && typeof resource !== 'function')) {
    throw invalidArgType('resource', 'Object', resource);
  }
  if (signal.aborted) return;
  await new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

export function transferableAbortSignal(signal) {
  if (signal === null || typeof signal !== 'object' || !('aborted' in signal)) {
    throw invalidArgType('signal', 'AbortSignal', signal);
  }
  return signal;
}
export function transferableAbortController() {
  return new AbortController();
}

export function getCallSites(frameCount = 10, options) {
  if (typeof frameCount === 'object' && frameCount !== null) frameCount = 10;
  validateNumber(frameCount, 'frameCount');
  if (frameCount < 1 || frameCount > 200) throw outOfRange('frameCount', '>= 1 && <= 200', frameCount);
  const stack = new Error().stack || '';
  const frames = [];
  for (const line of stack.split('\n').slice(2)) {
    const m = /^\s*at (?:(.*?) \()?(.*?):(\d+):(\d+)\)?$/.exec(line) || /^(.*?)@(.*?):(\d+):(\d+)$/.exec(line);
    if (!m) continue;
    frames.push({
      functionName: m[1] || '',
      scriptName: m[2],
      scriptId: '0',
      lineNumber: +m[3],
      column: +m[4],
      columnNumber: +m[4],
    });
    if (frames.length >= frameCount) break;
  }
  return frames;
}

export function setTraceSigInt() {}

export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;

export {
  inspect, format, formatWithOptions, stripVTControlCharacters, types, MIMEType, MIMEParams,
};

const util = {
  _errnoException,
  _exceptionWithHostPort,
  _extend,
  callbackify,
  debug,
  debuglog,
  deprecate,
  format,
  styleText,
  formatWithOptions,
  getCallSites,
  getSystemErrorMap,
  getSystemErrorName,
  getSystemErrorMessage,
  inherits,
  inspect,
  isArray,
  isDeepStrictEqual,
  isPartialDeepStrictEqual,
  markPromiseAsHandled,
  convertProcessSignalToExitCode,
  debounce,
  throttle,
  diff,
  promisify,
  stripVTControlCharacters,
  toUSVString,
  transferableAbortSignal,
  transferableAbortController,
  aborted,
  types,
  parseEnv,
  parseArgs,
  TextDecoder,
  TextEncoder,
  MIMEType,
  MIMEParams,
  setTraceSigInt,
};

export default util;
