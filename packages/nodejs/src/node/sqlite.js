// node:sqlite (Node 26 API) on the official SQLite WebAssembly build, see _sqlite_wasm.js.
//
// Databases are files in the container's VFS (or `:memory:`). The wasm module is loaded the first
// time a database is opened, through the loader set by configureSqlite(); `require('node:sqlite')`
// itself costs nothing. Behaviour, messages and error codes follow Node 26.14.0.
import { instantiateSqlite } from './_sqlite_wasm.js';

// ------------------------------------------------------------------ SQLite constants (C API)
const SQLITE_OK = 0;
const SQLITE_ABORT = 4;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_OPEN_READONLY = 0x1;
const SQLITE_OPEN_READWRITE = 0x2;
const SQLITE_OPEN_CREATE = 0x4;
const SQLITE_OPEN_URI = 0x40;
const SQLITE_UTF8 = 1;
const SQLITE_DETERMINISTIC = 0x800;
const SQLITE_DIRECTONLY = 0x80000;
const SQLITE_TRANSIENT = -1;
const DBCONFIG_ENABLE_FKEY = 1002;
const DBCONFIG_DEFENSIVE = 1010;
const DBCONFIG_DQS_DML = 1013;
const DBCONFIG_DQS_DDL = 1014;
const DESERIALIZE_FREEONCLOSE = 1;
const DESERIALIZE_RESIZEABLE = 2;
const MAX_INT64 = 2n ** 63n - 1n;
const MIN_INT64 = -(2n ** 63n);

export const constants = {
  SQLITE_CHANGESET_OMIT: 0, SQLITE_CHANGESET_REPLACE: 1, SQLITE_CHANGESET_ABORT: 2, SQLITE_CHANGESET_DATA: 1,
  SQLITE_CHANGESET_NOTFOUND: 2, SQLITE_CHANGESET_CONFLICT: 3, SQLITE_CHANGESET_CONSTRAINT: 4, SQLITE_CHANGESET_FOREIGN_KEY: 5,
  SQLITE_OK: 0, SQLITE_DENY: 1, SQLITE_IGNORE: 2, SQLITE_CREATE_INDEX: 1, SQLITE_CREATE_TABLE: 2, SQLITE_CREATE_TEMP_INDEX: 3,
  SQLITE_CREATE_TEMP_TABLE: 4, SQLITE_CREATE_TEMP_TRIGGER: 5, SQLITE_CREATE_TEMP_VIEW: 6, SQLITE_CREATE_TRIGGER: 7,
  SQLITE_CREATE_VIEW: 8, SQLITE_DELETE: 9, SQLITE_DROP_INDEX: 10, SQLITE_DROP_TABLE: 11, SQLITE_DROP_TEMP_INDEX: 12,
  SQLITE_DROP_TEMP_TABLE: 13, SQLITE_DROP_TEMP_TRIGGER: 14, SQLITE_DROP_TEMP_VIEW: 15, SQLITE_DROP_TRIGGER: 16,
  SQLITE_DROP_VIEW: 17, SQLITE_INSERT: 18, SQLITE_PRAGMA: 19, SQLITE_READ: 20, SQLITE_SELECT: 21, SQLITE_TRANSACTION: 22,
  SQLITE_UPDATE: 23, SQLITE_ATTACH: 24, SQLITE_DETACH: 25, SQLITE_ALTER_TABLE: 26, SQLITE_REINDEX: 27, SQLITE_ANALYZE: 28,
  SQLITE_CREATE_VTABLE: 29, SQLITE_DROP_VTABLE: 30, SQLITE_FUNCTION: 31, SQLITE_SAVEPOINT: 32, SQLITE_COPY: 0,
  SQLITE_RECURSIVE: 33,
};

const LIMITS = {
  length: 0, sqlLength: 1, column: 2, exprDepth: 3, compoundSelect: 4, vdbeOp: 5, functionArg: 6, attach: 7,
  likePatternLength: 8, variableNumber: 9, triggerDepth: 10,
};
const STMT_STATUS = { fullscanStep: 1, sort: 2, autoindex: 3, vmStep: 4, reprepare: 5, run: 6, filterMiss: 7, filterHit: 8, memused: 99 };

// ------------------------------------------------------------------ errors
function nodeError(Ctor, code, message) {
  const e = new Ctor(message);
  e.code = code;
  return e;
}
const invalidState = (m) => nodeError(Error, 'ERR_INVALID_STATE', m);
const argType = (name, what) => nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be ${what}.`);
function checkBool(v, name) {
  if (typeof v !== 'boolean') throw argType(name, 'a boolean');
}

// ------------------------------------------------------------------ wasm instance
let config = null;
let S = null; // instance helpers from instantiateSqlite()
let X = null; // raw exports
let pendingError = null; // a JS exception thrown inside a callback SQLite invoked

/** Called by the runtime: `{ loadModule(): WebAssembly.Module, fs, cwd() }`. */
export function configureSqlite(c) {
  config = c;
}

function lib() {
  if (S) return S;
  if (!config) throw nodeError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'node:sqlite is not configured in this environment');
  S = instantiateSqlite(config.loadModule(), config.fs, { cwd: config.cwd });
  X = S.exports;
  // The build's default VFS is "unix-none" (no shared memory, so no WAL). "unix" works through
  // the fcntl/mmap imports and behaves like Node's (WAL, -wal/-shm files).
  withCString('unix', (p) => X.sqlite3_vfs_register(X.sqlite3_vfs_find(p), 1));
  installTrampolines();
  return S;
}

function sqliteErrorFromDb(db) {
  const errcode = X.sqlite3_extended_errcode(db);
  const e = new Error(S.cstr(X.sqlite3_errmsg(db)));
  e.code = 'ERR_SQLITE_ERROR';
  e.errcode = errcode;
  e.errstr = S.cstr(X.sqlite3_errstr(errcode));
  return e;
}
function sqliteErrorFromCode(errcode) {
  const e = new Error(S.cstr(X.sqlite3_errstr(errcode)));
  e.code = 'ERR_SQLITE_ERROR';
  e.errcode = errcode;
  e.errstr = S.cstr(X.sqlite3_errstr(errcode));
  return e;
}
/** Throw the JS error a callback raised during this call, else SQLite's error for `db`. */
function fail(db) {
  if (pendingError) {
    const e = pendingError.error;
    pendingError = null;
    throw e;
  }
  throw sqliteErrorFromDb(db);
}

function withCString(s, fn) {
  const [p] = S.allocString(s);
  try {
    return fn(p);
  } finally {
    S.free(p);
  }
}

// ------------------------------------------------------------------ callbacks (C -> JS)
const callbacks = new Map(); // id -> descriptor
let nextCallbackId = 1;
const registerCallback = (d) => {
  const id = nextCallbackId++;
  callbacks.set(id, d);
  return id;
};
const tramp = {};

function toJsValue(v, useBigInt) {
  switch (X.sqlite3_value_type(v)) {
    case 1: {
      const n = X.sqlite3_value_int64(v);
      if (useBigInt) return n;
      if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `Value is too large to be represented as a JavaScript number: ${n}`);
      }
      return Number(n);
    }
    case 2:
      return X.sqlite3_value_double(v);
    case 3:
      return S.textAt(X.sqlite3_value_text(v), X.sqlite3_value_bytes(v));
    case 4: {
      const n = X.sqlite3_value_bytes(v);
      return n ? S.bytesAt(X.sqlite3_value_blob(v), n) : new Uint8Array(0);
    }
    default:
      return null;
  }
}
const argsOf = (argc, argv, useBigInt) => {
  const out = [];
  for (let i = 0; i < argc; i++) out.push(toJsValue(S.ptrAt(argv + i * 4), useBigInt));
  return out;
};

function setResult(ctx, value) {
  if (value === null || value === undefined) X.sqlite3_result_null(ctx);
  else if (typeof value === 'number') X.sqlite3_result_double(ctx, value);
  else if (typeof value === 'bigint') {
    if (value > MAX_INT64 || value < MIN_INT64) return resultError(ctx, 'BigInt value is too large for SQLite');
    X.sqlite3_result_int64(ctx, value);
  } else if (typeof value === 'string') {
    const [p, n] = S.allocString(value);
    X.sqlite3_result_text(ctx, p, n, SQLITE_TRANSIENT);
    S.free(p);
  } else if (ArrayBuffer.isView(value)) {
    const u8 = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const p = S.allocBytes(u8);
    X.sqlite3_result_blob(ctx, p, u8.length, SQLITE_TRANSIENT);
    S.free(p);
  } else if (value && typeof value.then === 'function') {
    resultError(ctx, 'Asynchronous user-defined functions are not supported');
  } else resultError(ctx, 'Returned JavaScript value cannot be converted to a SQLite value');
}
function resultError(ctx, message) {
  withCString(message, (p) => X.sqlite3_result_error(ctx, p, -1));
}
function callbackFailed(ctx, e) {
  if (!pendingError) pendingError = { error: e };
  resultError(ctx, String(e?.message ?? e));
}

function installTrampolines() {
  const udf = (ctx) => callbacks.get(X.sqlite3_user_data(ctx));
  tramp.func = S.addFunction((ctx, argc, argv) => {
    const d = udf(ctx);
    try {
      setResult(ctx, d.fn.apply(undefined, argsOf(argc, argv, d.useBigInt)));
    } catch (e) {
      callbackFailed(ctx, e);
    }
  }, 'vppp');
  // Aggregates keep their accumulator in a JS map keyed by SQLite's per-group context pointer.
  const accs = new Map();
  const accKey = (ctx, create) => X.sqlite3_aggregate_context(ctx, create ? 8 : 0);
  const initial = (d) => (typeof d.start === 'function' ? d.start() : d.start);
  tramp.step = S.addFunction((ctx, argc, argv) => {
    const d = udf(ctx);
    try {
      const key = accKey(ctx, true);
      const acc = accs.has(key) ? accs.get(key) : initial(d);
      accs.set(key, d.step(acc, ...argsOf(argc, argv, d.useBigInt)));
    } catch (e) {
      callbackFailed(ctx, e);
    }
  }, 'vppp');
  tramp.inverse = S.addFunction((ctx, argc, argv) => {
    const d = udf(ctx);
    try {
      const key = accKey(ctx, true);
      const acc = accs.has(key) ? accs.get(key) : initial(d);
      accs.set(key, d.inverse(acc, ...argsOf(argc, argv, d.useBigInt)));
    } catch (e) {
      callbackFailed(ctx, e);
    }
  }, 'vppp');
  const finish = (ctx, done) => {
    const d = udf(ctx);
    try {
      const key = accKey(ctx, false);
      const acc = key && accs.has(key) ? accs.get(key) : initial(d);
      if (done && key) accs.delete(key);
      setResult(ctx, d.result ? d.result(acc) : acc);
    } catch (e) {
      callbackFailed(ctx, e);
    }
  };
  tramp.final = S.addFunction((ctx) => finish(ctx, true), 'vp');
  tramp.value = S.addFunction((ctx) => finish(ctx, false), 'vp');
  tramp.destroy = S.addFunction((id) => callbacks.delete(id), 'vp');
  const str = (p) => (p ? S.cstr(p) : null);
  tramp.authorizer = S.addFunction((id, action, a, b, c, d) => {
    try {
      const r = callbacks.get(id).fn(action, str(a), str(b), str(c), str(d));
      if (!Number.isInteger(r)) throw nodeError(TypeError, 'ERR_INVALID_RETURN_VALUE', 'Authorizer callback must return an integer authorization code');
      return r;
    } catch (e) {
      if (!pendingError) pendingError = { error: e };
      return constants.SQLITE_DENY;
    }
  }, 'ipipppp');
  tramp.filter = S.addFunction((id, zTab) => {
    try {
      return callbacks.get(id).filter(S.cstr(zTab)) ? 1 : 0;
    } catch (e) {
      if (!pendingError) pendingError = { error: e };
      return 0;
    }
  }, 'ipp');
  tramp.conflict = S.addFunction((id, type) => {
    const d = callbacks.get(id);
    try {
      return d.onConflict ? d.onConflict(type) : constants.SQLITE_CHANGESET_ABORT;
    } catch (e) {
      if (!pendingError) pendingError = { error: e };
      return constants.SQLITE_CHANGESET_ABORT;
    }
  }, 'ipip');
}

// ------------------------------------------------------------------ binding and rows
function bindValue(db, stmt, i, v) {
  let rc;
  if (v === null || v === undefined) rc = X.sqlite3_bind_null(stmt, i);
  else if (typeof v === 'number') rc = X.sqlite3_bind_double(stmt, i, v);
  else if (typeof v === 'boolean') rc = X.sqlite3_bind_int64(stmt, i, v ? 1n : 0n);
  else if (typeof v === 'bigint') {
    if (v > MAX_INT64 || v < MIN_INT64) throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', 'BigInt value is too large to bind.');
    rc = X.sqlite3_bind_int64(stmt, i, v);
  } else if (typeof v === 'string') {
    const [p, n] = S.allocString(v);
    rc = X.sqlite3_bind_text(stmt, i, p, n, SQLITE_TRANSIENT);
    S.free(p);
  } else if (ArrayBuffer.isView(v)) {
    const u8 = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    const p = S.allocBytes(u8);
    rc = X.sqlite3_bind_blob(stmt, i, p, u8.length, SQLITE_TRANSIENT);
    S.free(p);
  } else {
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `Provided value cannot be bound to SQLite parameter ${i}.`);
  }
  if (rc !== SQLITE_OK) throw sqliteErrorFromDb(db);
}

const isNamedObject = (v) => v !== null && typeof v === 'object' && !ArrayBuffer.isView(v) && !Array.isArray(v);

function bindParams(st, args) {
  const { stmt, db } = st;
  X.sqlite3_reset(stmt);
  X.sqlite3_clear_bindings(stmt);
  let start = 0;
  if (args.length && isNamedObject(args[0])) {
    start = 1;
    const obj = args[0];
    for (const key of Object.keys(obj)) {
      let idx = withCString(key, (p) => X.sqlite3_bind_parameter_index(stmt, p));
      if (!idx && st.allowBare && !/^[$:@?]/.test(key)) {
        for (const prefix of ['$', ':', '@']) {
          idx = withCString(prefix + key, (p) => X.sqlite3_bind_parameter_index(stmt, p));
          if (idx) break;
        }
      }
      if (!idx) {
        if (st.allowUnknown) continue;
        throw invalidState(`Unknown named parameter '${key}'`);
      }
      bindValue(db, stmt, idx, obj[key]);
    }
  }
  let anon = 1;
  for (let i = start; i < args.length; i++) {
    while (X.sqlite3_bind_parameter_name(stmt, anon) !== 0) anon++;
    bindValue(db, stmt, anon, args[i]);
    anon++;
  }
}

function columnValue(stmt, i, readBigInts) {
  switch (X.sqlite3_column_type(stmt, i)) {
    case 1: {
      const n = X.sqlite3_column_int64(stmt, i);
      if (readBigInts) return n;
      if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `Value is too large to be represented as a JavaScript number: ${n}`);
      }
      return Number(n);
    }
    case 2:
      return X.sqlite3_column_double(stmt, i);
    case 3:
      return S.textAt(X.sqlite3_column_text(stmt, i), X.sqlite3_column_bytes(stmt, i));
    case 4: {
      const n = X.sqlite3_column_bytes(stmt, i);
      return n ? S.bytesAt(X.sqlite3_column_blob(stmt, i), n) : new Uint8Array(0);
    }
    default:
      return null;
  }
}

function readRow(st) {
  const { stmt } = st;
  const n = X.sqlite3_column_count(stmt);
  if (st.returnArrays) {
    const row = new Array(n);
    for (let i = 0; i < n; i++) row[i] = columnValue(stmt, i, st.readBigInts);
    return row;
  }
  const row = Object.create(null);
  for (let i = 0; i < n; i++) row[S.cstr(X.sqlite3_column_name(stmt, i))] = columnValue(stmt, i, st.readBigInts);
  return row;
}

function step(st) {
  const rc = X.sqlite3_step(st.stmt);
  if (rc === SQLITE_ROW || rc === SQLITE_DONE) {
    if (pendingError) fail(st.db);
    return rc === SQLITE_ROW;
  }
  X.sqlite3_reset(st.stmt);
  fail(st.db);
}

// ------------------------------------------------------------------ StatementSync
const kCreate = Symbol('owc.sqlite.create');
const stmtState = new WeakMap();
const IteratorProto = globalThis.Iterator?.prototype ?? Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));

function liveStmt(self) {
  const st = stmtState.get(self);
  if (!st) throw nodeError(TypeError, 'ERR_INVALID_THIS', 'Illegal invocation');
  if (!st.stmt) throw invalidState('statement has been finalized');
  return st;
}

export class StatementSync {
  constructor(token, dbState, stmt, options = {}) {
    if (token !== kCreate) throw nodeError(Error, 'ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    const st = {
      stmt,
      db: dbState.db,
      dbState,
      readBigInts: options.readBigInts ?? dbState.opts.readBigInts,
      returnArrays: options.returnArrays ?? dbState.opts.returnArrays,
      allowBare: options.allowBareNamedParameters ?? dbState.opts.allowBareNamedParameters,
      allowUnknown: options.allowUnknownNamedParameters ?? dbState.opts.allowUnknownNamedParameters,
    };
    stmtState.set(this, st);
    dbState.stmts.add(this);
    Object.defineProperty(this, 'sourceSQL', { enumerable: true, get: () => S.cstr(X.sqlite3_sql(liveStmt(this).stmt)) });
    Object.defineProperty(this, 'expandedSQL', {
      enumerable: true,
      get: () => {
        const p = X.sqlite3_expanded_sql(liveStmt(this).stmt);
        if (!p) throw nodeError(Error, 'ERR_SQLITE_ERROR', 'Expanded SQL text would exceed configured limits');
        try {
          return S.cstr(p);
        } finally {
          X.sqlite3_free(p);
        }
      },
    });
  }

  iterate(...params) {
    const st = liveStmt(this);
    bindParams(st, params);
    let done = false;
    const it = Object.create(IteratorProto);
    const finish = () => {
      done = true;
      if (st.stmt) X.sqlite3_reset(st.stmt);
      return { done: true, value: undefined };
    };
    Object.defineProperties(it, {
      next: {
        value() {
          if (done || !st.stmt) return { done: true, value: undefined };
          if (!step(st)) return finish();
          return { done: false, value: readRow(st) };
        },
        writable: true,
        configurable: true,
      },
      return: { value: finish, writable: true, configurable: true },
    });
    return it;
  }

  all(...params) {
    const st = liveStmt(this);
    bindParams(st, params);
    const rows = [];
    try {
      while (step(st)) rows.push(readRow(st));
    } finally {
      if (st.stmt) X.sqlite3_reset(st.stmt);
    }
    return rows;
  }

  get(...params) {
    const st = liveStmt(this);
    bindParams(st, params);
    try {
      return step(st) ? readRow(st) : undefined;
    } finally {
      if (st.stmt) X.sqlite3_reset(st.stmt);
    }
  }

  run(...params) {
    const st = liveStmt(this);
    bindParams(st, params);
    try {
      while (step(st));
    } finally {
      if (st.stmt) X.sqlite3_reset(st.stmt);
    }
    const changes = X.sqlite3_changes64(st.db);
    const lastInsertRowid = X.sqlite3_last_insert_rowid(st.db);
    return st.readBigInts ? { changes, lastInsertRowid } : { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
  }

  columns() {
    const { stmt } = liveStmt(this);
    const str = (p) => (p ? S.cstr(p) : null);
    const out = [];
    for (let i = 0, n = X.sqlite3_column_count(stmt); i < n; i++) {
      const c = Object.create(null);
      c.column = str(X.sqlite3_column_origin_name(stmt, i));
      c.database = str(X.sqlite3_column_database_name(stmt, i));
      c.name = str(X.sqlite3_column_name(stmt, i));
      c.table = str(X.sqlite3_column_table_name(stmt, i));
      c.type = str(X.sqlite3_column_decltype(stmt, i));
      out.push(c);
    }
    return out;
  }

  stat(counter) {
    const { stmt } = liveStmt(this);
    if (typeof counter !== 'string') throw argType('counter', 'a string');
    if (!(counter in STMT_STATUS)) throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', 'The "counter" argument is not a valid statistic name.');
    return X.sqlite3_stmt_status(stmt, STMT_STATUS[counter], 0);
  }

  resetStats() {
    const { stmt } = liveStmt(this);
    for (const op of Object.values(STMT_STATUS)) if (op !== 99) X.sqlite3_stmt_status(stmt, op, 1);
  }

  setAllowBareNamedParameters(enabled) {
    const st = liveStmt(this);
    checkBool(enabled, 'allowBareNamedParameters');
    st.allowBare = enabled;
  }

  setAllowUnknownNamedParameters(enabled) {
    const st = liveStmt(this);
    checkBool(enabled, 'enabled');
    st.allowUnknown = enabled;
  }

  setReadBigInts(readBigInts) {
    const st = liveStmt(this);
    checkBool(readBigInts, 'readBigInts');
    st.readBigInts = readBigInts;
  }

  setReturnArrays(returnArrays) {
    const st = liveStmt(this);
    checkBool(returnArrays, 'returnArrays');
    st.returnArrays = returnArrays;
  }

  close() {
    const st = liveStmt(this);
    finalizeStmt(this, st);
  }
}
Object.defineProperty(StatementSync, 'name', { value: 'Statement' });

function finalizeStmt(self, st) {
  if (!st.stmt) return;
  X.sqlite3_finalize(st.stmt);
  st.stmt = 0;
  st.dbState.stmts.delete(self);
}

// ------------------------------------------------------------------ DatabaseSync
const dbState = new WeakMap();
function stateOf(self) {
  const st = dbState.get(self);
  if (!st) throw nodeError(TypeError, 'ERR_INVALID_THIS', 'Illegal invocation');
  return st;
}
function openState(self) {
  const st = stateOf(self);
  if (!st.db) throw invalidState('database is not open');
  return st;
}

function toPathString(path) {
  const bad = () => argType('path', 'a string, Uint8Array, or URL without null bytes');
  let p;
  let uri = false;
  if (typeof path === 'string') p = path;
  else if (path instanceof Uint8Array) p = new TextDecoder().decode(path);
  else if (path instanceof URL) {
    if (path.protocol !== 'file:') throw nodeError(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file:');
    p = path.href;
    uri = true;
  } else throw bad();
  if (p.includes('\0')) throw bad();
  return { path: p, uri: uri || p.startsWith('file:') };
}

const BOOL_OPTIONS = {
  open: true,
  readOnly: false,
  enableForeignKeyConstraints: true,
  enableDoubleQuotedStringLiterals: false,
  allowExtension: false,
  readBigInts: false,
  returnArrays: false,
  allowBareNamedParameters: true,
  allowUnknownNamedParameters: false,
  defensive: true,
};

function parseOptions(options) {
  if (options === undefined) options = {};
  if (options === null || typeof options !== 'object') throw argType('options', 'an object');
  const opts = {};
  for (const [k, def] of Object.entries(BOOL_OPTIONS)) {
    const v = options[k];
    if (v === undefined) opts[k] = def;
    else {
      checkBool(v, `options.${k}`);
      opts[k] = v;
    }
  }
  if (options.timeout !== undefined) {
    if (!Number.isInteger(options.timeout)) throw argType('options.timeout', 'an integer');
    opts.timeout = options.timeout;
  } else opts.timeout = 0;
  if (options.limits !== undefined) {
    if (options.limits === null || typeof options.limits !== 'object') throw argType('options.limits', 'an object');
    opts.limits = options.limits;
  }
  return opts;
}

function dbConfig(db, op, value) {
  return X.sqlite3__wasm_db_config_ip(db, op, value, 0);
}

function openDatabase(st) {
  lib();
  const { path, uri } = st.location;
  const flags = (st.opts.readOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE) | (uri ? SQLITE_OPEN_URI : 0);
  const rc = withCString(path, (p) => X.sqlite3_open_v2(p, S.scratch, flags, 0));
  const db = S.ptrAt(S.scratch);
  if (rc !== SQLITE_OK) {
    const e = db ? sqliteErrorFromDb(db) : sqliteErrorFromCode(rc);
    if (db) X.sqlite3_close_v2(db);
    throw e;
  }
  st.db = db;
  dbConfig(db, DBCONFIG_DQS_DML, st.opts.enableDoubleQuotedStringLiterals ? 1 : 0);
  dbConfig(db, DBCONFIG_DQS_DDL, st.opts.enableDoubleQuotedStringLiterals ? 1 : 0);
  dbConfig(db, DBCONFIG_ENABLE_FKEY, st.opts.enableForeignKeyConstraints ? 1 : 0);
  dbConfig(db, DBCONFIG_DEFENSIVE, st.opts.defensive ? 1 : 0);
  if (st.opts.timeout) X.sqlite3_busy_timeout(db, st.opts.timeout);
  for (const [k, v] of Object.entries(st.opts.limits || {})) {
    if (k in LIMITS && v !== undefined) X.sqlite3_limit(db, LIMITS[k], v);
  }
}

function closeDatabase(st) {
  for (const s of [...st.stmts]) finalizeStmt(s, stmtState.get(s));
  for (const sess of [...st.sessions]) closeSession(sess);
  X.sqlite3_close_v2(st.db);
  st.db = 0;
}

function makeLimits(st) {
  const target = {};
  for (const k of Object.keys(LIMITS)) target[k] = 0;
  return new Proxy(target, {
    get(t, k) {
      if (typeof k === 'string' && k in LIMITS) return st.db ? X.sqlite3_limit(st.db, LIMITS[k], -1) : undefined;
      return Reflect.get(t, k);
    },
    set(t, k, v) {
      if (typeof k === 'string' && k in LIMITS) {
        if (!Number.isInteger(v) || v < 0) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "limits.${k}" is out of range. It must be a non-negative integer. Received ${v}`);
        if (!st.db) throw invalidState('database is not open');
        X.sqlite3_limit(st.db, LIMITS[k], v);
        return true;
      }
      return Reflect.set(t, k, v);
    },
    getOwnPropertyDescriptor(t, k) {
      const d = Reflect.getOwnPropertyDescriptor(t, k);
      if (d && typeof k === 'string' && k in LIMITS) d.value = st.db ? X.sqlite3_limit(st.db, LIMITS[k], -1) : undefined;
      return d;
    },
  });
}

/** `new DatabaseSync(path[, options])` — also exported as `Database` (Node 26). */
export function DatabaseSync(path, options) {
  if (!new.target) throw nodeError(TypeError, 'ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without `new`');
  const location = toPathString(path);
  const opts = parseOptions(options);
  const st = { location, opts, db: 0, stmts: new Set(), sessions: new Set() };
  dbState.set(this, st);
  Object.defineProperty(this, 'isOpen', { enumerable: true, get: () => !!st.db });
  Object.defineProperty(this, 'isTransaction', { enumerable: true, get: () => !!st.db && X.sqlite3_get_autocommit(st.db) === 0 });
  Object.defineProperty(this, 'limits', { enumerable: true, value: makeLimits(st) });
  if (opts.open) openDatabase(st);
}
Object.defineProperty(DatabaseSync, 'name', { value: 'Database' });
Object.defineProperty(DatabaseSync, 'length', { value: 0 });

class DatabaseMethods {
  open() {
    const st = stateOf(this);
    if (st.db) throw invalidState('database is already open');
    openDatabase(st);
  }

  close() {
    closeDatabase(openState(this));
  }

  prepare(sql, options) {
    const st = openState(this);
    if (typeof sql !== 'string') throw argType('sql', 'a string');
    if (options !== undefined && (options === null || typeof options !== 'object')) throw argType('options', 'an object');
    const o = {};
    for (const k of ['readBigInts', 'returnArrays', 'allowBareNamedParameters', 'allowUnknownNamedParameters']) {
      if (options?.[k] !== undefined) {
        checkBool(options[k], `options.${k}`);
        o[k] = options[k];
      }
    }
    const [p, n] = S.allocString(sql);
    let rc;
    try {
      rc = X.sqlite3_prepare_v2(st.db, p, n, S.scratch, 0);
    } finally {
      S.free(p);
    }
    if (rc !== SQLITE_OK) fail(st.db);
    const stmt = S.ptrAt(S.scratch);
    if (!stmt) throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', 'The SQL query contains no statements.');
    return new StatementSync(kCreate, st, stmt, o);
  }

  exec(sql) {
    const st = openState(this);
    if (typeof sql !== 'string') throw argType('sql', 'a string');
    const rc = withCString(sql, (p) => X.sqlite3_exec(st.db, p, 0, 0, 0));
    if (rc !== SQLITE_OK || pendingError) fail(st.db);
  }

  function(name, options, fn) {
    const st = openState(this);
    if (typeof name !== 'string') throw argType('name', 'a string');
    if (typeof options === 'function') [fn, options] = [options, {}];
    if (options === undefined || options === null) options = {};
    if (typeof options !== 'object') throw argType('options', 'an object');
    if (typeof fn !== 'function') throw argType('function', 'a function');
    const flags = udfFlags(options);
    const nArg = options.varargs ? -1 : fn.length;
    const id = registerCallback({ fn, useBigInt: !!options.useBigIntArguments });
    const rc = withCString(name, (p) => X.sqlite3_create_function_v2(st.db, p, nArg, flags, id, tramp.func, 0, 0, tramp.destroy));
    if (rc !== SQLITE_OK) fail(st.db);
  }

  aggregate(name, options) {
    const st = openState(this);
    if (typeof name !== 'string') throw argType('name', 'a string');
    if (options === null || typeof options !== 'object') throw argType('options', 'an object');
    if (!('start' in options)) throw argType('options.start', 'a function or a primitive value');
    if (typeof options.step !== 'function') throw argType('options.step', 'a function');
    if (options.result !== undefined && typeof options.result !== 'function') throw argType('options.result', 'a function');
    if (options.inverse !== undefined && typeof options.inverse !== 'function') throw argType('options.inverse', 'a function');
    const flags = udfFlags(options);
    const nArg = options.varargs ? -1 : Math.max(options.step.length - 1, 0);
    const id = registerCallback({ start: options.start, step: options.step, result: options.result, inverse: options.inverse, useBigInt: !!options.useBigIntArguments });
    const rc = withCString(name, (p) =>
      options.inverse
        ? X.sqlite3_create_window_function(st.db, p, nArg, flags, id, tramp.step, tramp.final, tramp.value, tramp.inverse, tramp.destroy)
        : X.sqlite3_create_function_v2(st.db, p, nArg, flags, id, 0, tramp.step, tramp.final, tramp.destroy),
    );
    if (rc !== SQLITE_OK) fail(st.db);
  }

  createTagStore(maxSize = 1000) {
    openState(this);
    if (!Number.isInteger(maxSize) || maxSize < 1) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "maxSize" is out of range. It must be >= 1. Received ${maxSize}`);
    return new SQLTagStore(kCreate, this, maxSize);
  }

  location(dbName = 'main') {
    const st = openState(this);
    if (typeof dbName !== 'string') throw argType('dbName', 'a string');
    const p = withCString(dbName, (n) => X.sqlite3_db_filename(st.db, n));
    const s = p ? S.cstr(p) : '';
    return s === '' ? null : s;
  }

  createSession(options = {}) {
    const st = openState(this);
    if (options === null || typeof options !== 'object') throw argType('options', 'an object');
    const dbName = options.db ?? 'main';
    if (typeof dbName !== 'string') throw argType('options.db', 'a string');
    if (options.table !== undefined && typeof options.table !== 'string') throw argType('options.table', 'a string');
    const rc = withCString(dbName, (p) => X.sqlite3session_create(st.db, p, S.scratch));
    if (rc !== SQLITE_OK) throw sqliteErrorFromCode(rc);
    const session = S.ptrAt(S.scratch);
    const rc2 = options.table === undefined ? X.sqlite3session_attach(session, 0) : withCString(options.table, (p) => X.sqlite3session_attach(session, p));
    if (rc2 !== SQLITE_OK) {
      X.sqlite3session_delete(session);
      throw sqliteErrorFromCode(rc2);
    }
    const s = new Session(kCreate, st, session);
    st.sessions.add(s);
    return s;
  }

  applyChangeset(changeset, options = {}) {
    const st = openState(this);
    if (!(changeset instanceof Uint8Array)) throw argType('changeset', 'a Uint8Array');
    if (options === null || typeof options !== 'object') throw argType('options', 'an object');
    if (options.filter !== undefined && typeof options.filter !== 'function') throw argType('options.filter', 'a function');
    if (options.onConflict !== undefined && typeof options.onConflict !== 'function') throw argType('options.onConflict', 'a function');
    const id = registerCallback({ filter: options.filter, onConflict: options.onConflict });
    const p = S.allocBytes(changeset);
    let rc;
    try {
      rc = X.sqlite3changeset_apply(st.db, changeset.length, p, options.filter ? tramp.filter : 0, tramp.conflict, id);
    } finally {
      S.free(p);
      callbacks.delete(id);
    }
    if (pendingError) fail(st.db);
    if (rc === SQLITE_OK) return true;
    if (rc === SQLITE_ABORT) return false;
    throw sqliteErrorFromDb(st.db);
  }

  enableLoadExtension(allow) {
    const st = openState(this);
    checkBool(allow, 'allow');
    if (!st.opts.allowExtension) throw invalidState('Cannot enable extension loading because it was disabled at database creation.');
    if (allow) throw nodeError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'SQLite extensions are native code and cannot be loaded in OpenWebContainer');
  }

  loadExtension(path) {
    const st = openState(this);
    if (typeof path !== 'string') throw argType('path', 'a string');
    if (!st.opts.allowExtension) throw invalidState('Cannot load SQLite extensions because extension loading is disabled.');
    throw nodeError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'SQLite extensions are native code and cannot be loaded in OpenWebContainer');
  }

  enableDefensive(active) {
    const st = openState(this);
    checkBool(active, 'active');
    dbConfig(st.db, DBCONFIG_DEFENSIVE, active ? 1 : 0);
  }

  serialize(dbName = 'main') {
    const st = openState(this);
    if (typeof dbName !== 'string') throw argType('dbName', 'a string');
    const p = withCString(dbName, (n) => X.sqlite3_serialize(st.db, n, S.scratch, 0));
    const size = Number(S.i64At(S.scratch));
    if (!p) {
      if (size === 0) return new Uint8Array(0);
      fail(st.db);
    }
    try {
      return S.bytesAt(p, size);
    } finally {
      X.sqlite3_free(p);
    }
  }

  deserialize(buffer, options = {}) {
    const st = openState(this);
    if (!(buffer instanceof Uint8Array)) throw argType('buffer', 'a Uint8Array');
    const dbName = options?.dbName ?? 'main';
    if (typeof dbName !== 'string') throw argType('options.dbName', 'a string');
    const p = S.allocBytes(buffer, (n) => X.sqlite3_malloc(n));
    const n = BigInt(buffer.length);
    const rc = withCString(dbName, (name) => X.sqlite3_deserialize(st.db, name, p, n, n, DESERIALIZE_FREEONCLOSE | DESERIALIZE_RESIZEABLE));
    if (rc !== SQLITE_OK) fail(st.db);
  }

  setAuthorizer(callback) {
    const st = openState(this);
    if (callback !== null && typeof callback !== 'function') throw argType('callback', 'a function or null');
    if (st.authorizer) callbacks.delete(st.authorizer);
    st.authorizer = null;
    if (callback === null) {
      X.sqlite3_set_authorizer(st.db, 0, 0);
      return;
    }
    st.authorizer = registerCallback({ fn: callback });
    X.sqlite3_set_authorizer(st.db, tramp.authorizer, st.authorizer);
  }

  createModule() {
    openState(this);
    throw nodeError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'database.createModule() (JavaScript virtual tables) is not supported in OpenWebContainer');
  }

  [Symbol.dispose]() {
    const st = stateOf(this);
    if (st.db) closeDatabase(st);
  }
}
for (const k of Reflect.ownKeys(DatabaseMethods.prototype)) {
  if (k === 'constructor') continue;
  Object.defineProperty(DatabaseSync.prototype, k, { ...Object.getOwnPropertyDescriptor(DatabaseMethods.prototype, k), enumerable: false });
}

function udfFlags(options) {
  for (const k of ['useBigIntArguments', 'varargs', 'deterministic', 'directOnly']) {
    if (options[k] !== undefined) checkBool(options[k], `options.${k}`);
  }
  return SQLITE_UTF8 | (options.deterministic ? SQLITE_DETERMINISTIC : 0) | (options.directOnly ? SQLITE_DIRECTONLY : 0);
}

// ------------------------------------------------------------------ Session
const sessionState = new WeakMap();
export class Session {
  constructor(token, dbSt, session) {
    if (token !== kCreate) throw nodeError(Error, 'ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    sessionState.set(this, { dbSt, session });
  }

  #live() {
    const s = sessionState.get(this);
    if (!s.dbSt.db) throw invalidState('database is not open');
    if (!s.session) throw invalidState('session is not open');
    return s;
  }

  #output(fn) {
    const s = this.#live();
    const rc = fn(s.session, S.scratch, S.scratch + 8);
    if (rc !== SQLITE_OK) throw sqliteErrorFromCode(rc);
    const n = S.i32At(S.scratch);
    const p = S.ptrAt(S.scratch + 8);
    try {
      return n ? S.bytesAt(p, n) : new Uint8Array(0);
    } finally {
      if (p) X.sqlite3_free(p);
    }
  }

  changeset() {
    return this.#output(X.sqlite3session_changeset);
  }

  patchset() {
    return this.#output(X.sqlite3session_patchset);
  }

  close() {
    this.#live();
    closeSession(this);
  }
}
function closeSession(sess) {
  const s = sessionState.get(sess);
  if (!s.session) return;
  X.sqlite3session_delete(s.session);
  s.session = 0;
  s.dbSt.sessions.delete(sess);
}

// ------------------------------------------------------------------ SQLTagStore
const tagState = new WeakMap();
class SQLTagStore {
  constructor(token, db, capacity) {
    if (token !== kCreate) throw nodeError(Error, 'ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
    const cache = new Map();
    tagState.set(this, { db, capacity, cache });
    Object.defineProperty(this, 'db', { enumerable: true, value: db });
    Object.defineProperty(this, 'capacity', { enumerable: true, get: () => capacity });
    Object.defineProperty(this, 'size', { enumerable: true, get: () => cache.size });
  }

  #stmt(strings) {
    const t = tagState.get(this);
    if (!Array.isArray(strings)) throw argType('strings', 'a template strings array');
    const sql = strings.join('?');
    let s = t.cache.get(sql);
    if (s) {
      t.cache.delete(sql); // LRU: move to the end
    } else {
      s = t.db.prepare(sql);
      if (t.cache.size >= t.capacity) {
        const oldest = t.cache.keys().next().value;
        t.cache.get(oldest)?.close?.();
        t.cache.delete(oldest);
      }
    }
    t.cache.set(sql, s);
    return s;
  }

  get(strings, ...values) {
    return this.#stmt(strings).get(...values);
  }

  all(strings, ...values) {
    return this.#stmt(strings).all(...values);
  }

  iterate(strings, ...values) {
    return this.#stmt(strings).iterate(...values);
  }

  run(strings, ...values) {
    return this.#stmt(strings).run(...values);
  }

  clear() {
    const t = tagState.get(this);
    for (const s of t.cache.values()) {
      try {
        s.close();
      } catch {}
    }
    t.cache.clear();
  }
}

// ------------------------------------------------------------------ backup()
/** Copy `sourceDb` to the database file `path`, `rate` pages per event-loop turn. Resolves the page count. */
export function backup(sourceDb, path, options = {}) {
  return new Promise((resolve, reject) => {
    let src;
    try {
      src = openState(sourceDb);
      if (options === null || typeof options !== 'object') throw argType('options', 'an object');
    } catch (e) {
      reject(e);
      return;
    }
    const { source = 'main', target = 'main', rate = 100, progress } = options;
    if (!Number.isInteger(rate)) return reject(argType('options.rate', 'an integer'));
    if (progress !== undefined && typeof progress !== 'function') return reject(argType('options.progress', 'a function'));
    let dest;
    let handle;
    try {
      const { path: p } = toPathString(path);
      const rc = withCString(p, (q) => X.sqlite3_open_v2(q, S.scratch, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0));
      dest = S.ptrAt(S.scratch);
      if (rc !== SQLITE_OK) throw dest ? sqliteErrorFromDb(dest) : sqliteErrorFromCode(rc);
      handle = withCString(target, (t) => withCString(source, (s) => X.sqlite3_backup_init(dest, t, src.db, s)));
      if (!handle) throw sqliteErrorFromDb(dest);
    } catch (e) {
      if (dest) X.sqlite3_close_v2(dest);
      return reject(e);
    }
    const tick = () => {
      try {
        const rc = X.sqlite3_backup_step(handle, rate);
        const totalPages = X.sqlite3_backup_pagecount(handle);
        const remainingPages = X.sqlite3_backup_remaining(handle);
        if (rc === SQLITE_OK || rc === 5 || rc === 6) {
          // OK, BUSY, LOCKED: continue on the next turn
          progress?.({ totalPages, remainingPages });
          setTimeout(tick, 0);
          return;
        }
        X.sqlite3_backup_finish(handle);
        if (rc !== SQLITE_DONE) {
          const e = sqliteErrorFromDb(dest);
          X.sqlite3_close_v2(dest);
          return reject(e);
        }
        X.sqlite3_close_v2(dest);
        resolve(totalPages);
      } catch (e) {
        X.sqlite3_close_v2(dest);
        reject(e);
      }
    };
    tick();
  });
}

// Node 26: `Database`/`Statement` are the same classes as `DatabaseSync`/`StatementSync`.
export const Database = DatabaseSync;
export const Statement = StatementSync;

const sqlite = { Database, DatabaseSync, Session, Statement, StatementSync, backup, constants };
export default sqlite;
