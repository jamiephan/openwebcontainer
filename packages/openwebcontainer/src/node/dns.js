// node:dns — the browser has no resolver. localhost resolves locally; other names
// resolve to a placeholder (actual connections are made by hostname through the proxy).
import { isLocalHost, isIP } from './net.js';
import process from '../runtime/process-core.js';

function resolveName(hostname, family) {
  if (isIP(hostname)) return { address: hostname, family: isIP(hostname) };
  if (isLocalHost(hostname)) return family === 6 ? { address: '::1', family: 6 } : { address: '127.0.0.1', family: 4 };
  // Placeholder from TEST-NET-2; the proxy connects by hostname.
  return { address: '198.51.100.1', family: 4 };
}

export function lookup(hostname, opts, cb) {
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
  if (typeof opts === 'number') opts = { family: opts };
  const r = resolveName(hostname, opts?.family);
  process.nextTick(() => {
    if (opts?.all) cb(null, [r]);
    else cb(null, r.address, r.family);
  });
}

export function resolve(hostname, rrtype, cb) {
  if (typeof rrtype === 'function') {
    cb = rrtype;
    rrtype = 'A';
  }
  process.nextTick(() => cb(null, [resolveName(hostname).address]));
}
export const resolve4 = (h, o, cb) => resolve(h, typeof o === 'function' ? o : cb);
export const resolve6 = (h, o, cb) => process.nextTick(() => (typeof o === 'function' ? o : cb)(null, ['::1']));
export function reverse(ip, cb) {
  process.nextTick(() => cb(null, isLocalHost(ip) ? ['localhost'] : []));
}
export function lookupService(addr, port, cb) {
  process.nextTick(() => cb(null, 'localhost', String(port)));
}
export function getServers() {
  return ['127.0.0.53'];
}
export function setServers() {}
export function setDefaultResultOrder() {}
export function getDefaultResultOrder() {
  return 'ipv4first';
}
export class Resolver {
  resolve(h, t, cb) {
    return resolve(h, t, cb);
  }
  resolve4(h, o, cb) {
    return resolve4(h, o, cb);
  }
  resolve6(h, o, cb) {
    return resolve6(h, o, cb);
  }
  reverse(ip, cb) {
    return reverse(ip, cb);
  }
  setServers() {}
  getServers() {
    return getServers();
  }
  cancel() {}
}

const p = (fn) => (...a) => new Promise((res, rej) => fn(...a, (e, ...r) => (e ? rej(e) : res(r.length > 1 ? { address: r[0], family: r[1] } : r[0]))));
export const promises = {
  lookup: (h, o) =>
    new Promise((res) => {
      const opts = typeof o === 'number' ? { family: o } : o || {};
      const r = resolveName(h, opts.family);
      res(opts.all ? [r] : r);
    }),
  resolve: p(resolve),
  resolve4: p(resolve4),
  resolve6: p(resolve6),
  reverse: p(reverse),
  lookupService: (a, port) => Promise.resolve({ hostname: 'localhost', service: String(port) }),
  getServers,
  setServers,
  setDefaultResultOrder,
  Resolver,
};

export const ADDRCONFIG = 1024;
export const V4MAPPED = 2048;
export const ALL = 256;
export const NOTFOUND = 'ENOTFOUND';

// c-ares error codes (Node's dns.NODATA, dns.SERVFAIL, ...).
export const errorCodes = { NODATA: 'ENODATA', FORMERR: 'EFORMERR', SERVFAIL: 'ESERVFAIL', NOTFOUND: 'ENOTFOUND', NOTIMP: 'ENOTIMP', REFUSED: 'EREFUSED', BADQUERY: 'EBADQUERY', BADNAME: 'EBADNAME', BADFAMILY: 'EBADFAMILY', BADRESP: 'EBADRESP', CONNREFUSED: 'ECONNREFUSED', TIMEOUT: 'ETIMEOUT', EOF: 'EOF', FILE: 'EFILE', NOMEM: 'ENOMEM', DESTRUCTION: 'EDESTRUCTION', BADSTR: 'EBADSTR', BADFLAGS: 'EBADFLAGS', NONAME: 'ENONAME', BADHINTS: 'EBADHINTS', NOTINITIALIZED: 'ENOTINITIALIZED', LOADIPHLPAPI: 'ELOADIPHLPAPI', ADDRGETNETWORKPARAMS: 'EADDRGETNETWORKPARAMS', CANCELLED: 'ECANCELLED' };
Object.assign(promises, errorCodes, { getDefaultResultOrder });

const dns = { lookup, resolve, resolve4, resolve6, reverse, lookupService, getServers, setServers, setDefaultResultOrder, getDefaultResultOrder, Resolver, promises, ADDRCONFIG, V4MAPPED, ALL, ...errorCodes };
export default dns;
