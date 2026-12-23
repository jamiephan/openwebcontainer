// mongo-lite: a tiny, demo-only server that speaks enough of the MongoDB wire protocol for
// Mongoose's basic CRUD, storing each collection as JSON documents in a node:sqlite table.
// It is NOT MongoDB: no auth, transactions, replication, real indexes or query planner. Filters
// are evaluated in JavaScript over every document, which is fine for a few hundred records.
// Supported: hello/isMaster, ping, buildInfo, insert, find (equality, $eq/$ne/$gt/$gte/$lt/$lte/
// $in/$nin/$exists/$regex, $and/$or, sort/skip/limit, simple projections), getMore, killCursors,
// update and findAndModify ($set/$unset/$inc/$push/$setOnInsert, upsert), delete, count,
// aggregate ($match/$sort/$skip/$limit/$count, $group with $sum), create, createIndexes (unique
// indexes are enforced), listIndexes, listCollections, drop, dropDatabase, endSessions.
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { BSON, EJSON, ObjectId } from 'bson';

const OP_REPLY = 1, OP_QUERY = 2004, OP_MSG = 2013;

class CommandError extends Error {
  constructor(message, code = 2, codeName = 'BadValue') {
    super(message);
    Object.assign(this, { code, codeName });
  }
}

// ------------------------------------------------------------------ matching
const get = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
const typeRank = (v) => (v == null ? 0 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : v instanceof ObjectId ? 4 : typeof v === 'boolean' ? 5 : v instanceof Date ? 6 : 3);
const scalar = (v) => (v instanceof ObjectId ? v.toHexString() : v instanceof Date ? v.getTime() : typeof v?.toNumber === 'function' ? v.toNumber() : v);

function compare(a, b) {
  const ra = typeRank(a), rb = typeRank(b);
  if (ra !== rb) return ra - rb;
  const [x, y] = ra === 3 ? [EJSON.stringify(a), EJSON.stringify(b)] : [scalar(a), scalar(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}
const equals = (a, b) => compare(a ?? null, b ?? null) === 0;
const clone = (doc) => EJSON.parse(EJSON.stringify(doc, { relaxed: true }), { relaxed: true });

// A field matches when its value, or (for arrays) any element, satisfies the test.
const anyValue = (value, test) => test(value) || (Array.isArray(value) && value.some(test));

function matchCondition(value, cond) {
  if (cond instanceof RegExp) return anyValue(value, (v) => typeof v === 'string' && cond.test(v));
  const isOps = cond && typeof cond === 'object' && !Array.isArray(cond) && Object.keys(cond).length > 0 && Object.keys(cond).every((k) => k.startsWith('$'));
  if (!isOps) return anyValue(value, (v) => equals(v, cond));
  return Object.entries(cond).every(([op, arg]) => {
    switch (op) {
      case '$eq': return anyValue(value, (v) => equals(v, arg));
      case '$ne': return !anyValue(value, (v) => equals(v, arg));
      case '$gt': return anyValue(value, (v) => v != null && compare(v, arg) > 0);
      case '$gte': return anyValue(value, (v) => v != null && compare(v, arg) >= 0);
      case '$lt': return anyValue(value, (v) => v != null && compare(v, arg) < 0);
      case '$lte': return anyValue(value, (v) => v != null && compare(v, arg) <= 0);
      case '$in': return arg.some((a) => matchCondition(value, a));
      case '$nin': return !arg.some((a) => matchCondition(value, a));
      case '$exists': return (value !== undefined) === Boolean(arg);
      case '$regex': return matchCondition(value, new RegExp(arg, cond.$options ?? ''));
      case '$options': return true;
      default: throw new CommandError(`unsupported query operator ${op}`);
    }
  });
}

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$and') return cond.every((f) => matches(doc, f));
    if (key === '$or') return cond.some((f) => matches(doc, f));
    if (key === '$nor') return !cond.some((f) => matches(doc, f));
    return matchCondition(get(doc, key), cond);
  });
}

const sortDocs = (docs, sort) =>
  sort && Object.keys(sort).length ? docs.sort((a, b) => Object.entries(sort).reduce((r, [k, dir]) => r || compare(get(a, k), get(b, k)) * (dir < 0 ? -1 : 1), 0)) : docs;

function project(doc, projection) {
  const keys = Object.keys(projection ?? {}), fields = keys.filter((k) => k !== '_id');
  if (!keys.length) return doc;
  const keepId = Boolean(projection._id ?? true);
  if (fields.length ? projection[fields[0]] : projection._id) {
    return Object.fromEntries([...(keepId ? ['_id'] : []), ...fields].filter((k) => k in doc).map((k) => [k, doc[k]]));
  }
  const out = { ...doc };
  for (const k of keepId ? fields : keys) delete out[k];
  return out;
}

// ------------------------------------------------------------------ updates
function setPath(doc, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  const target = keys.reduce((o, k) => (o[k] ??= {}), doc);
  if (value === undefined) delete target[last];
  else target[last] = value;
}

function applyUpdate(doc, update, inserting) {
  const ops = Object.keys(update);
  if (!ops.some((k) => k.startsWith('$'))) return { _id: doc._id, ...update }; // replacement
  for (const [op, fields] of Object.entries(update)) {
    for (const [path, arg] of Object.entries(fields)) {
      if (op === '$set' || (op === '$setOnInsert' && inserting)) setPath(doc, path, arg);
      else if (op === '$unset') setPath(doc, path, undefined);
      else if (op === '$inc') setPath(doc, path, (get(doc, path) ?? 0) + arg);
      else if (op === '$push') setPath(doc, path, [...(get(doc, path) ?? []), ...(arg?.$each ?? [arg])]);
      else if (op !== '$setOnInsert') throw new CommandError(`unsupported update operator ${op}`);
    }
  }
  return doc;
}

// The document an upsert starts from: the filter's plain equality fields.
const upsertBase = (filter) => Object.fromEntries(Object.entries(filter).filter(([k, v]) => !k.startsWith('$') && !(v && typeof v === 'object' && Object.keys(v).some((o) => o.startsWith('$')))));

// ------------------------------------------------------------------ storage
class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS _indexes (ns TEXT, name TEXT, spec TEXT, PRIMARY KEY (ns, name))');
  }
  collections(dbName) {
    return this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'").all(`${dbName.replace(/[_%\\]/g, '\\$&')}.%`).map((r) => r.name.slice(dbName.length + 1));
  }
  table(ns, create = false) {
    if (create) this.db.exec(`CREATE TABLE IF NOT EXISTS "${ns.replaceAll('"', '""')}" (id TEXT PRIMARY KEY, doc TEXT NOT NULL)`);
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(ns) ? `"${ns.replaceAll('"', '""')}"` : null;
  }
  all(ns) {
    const t = this.table(ns);
    return t ? this.db.prepare(`SELECT doc FROM ${t} ORDER BY rowid`).all().map((r) => EJSON.parse(r.doc, { relaxed: true })) : [];
  }
  indexes(ns) {
    return this.db.prepare('SELECT spec FROM _indexes WHERE ns = ?').all(ns).map((r) => JSON.parse(r.spec));
  }
  save(ns, doc, isNew) {
    const all = this.all(ns), others = all.filter((d) => !equals(d._id, doc._id));
    if (isNew && others.length < all.length) throw new CommandError(`E11000 duplicate key error collection: ${ns} index: _id_`, 11000, 'DuplicateKey');
    for (const ix of this.indexes(ns).filter((i) => i.unique)) {
      const keys = Object.keys(ix.key);
      if (others.some((d) => keys.every((k) => equals(get(d, k), get(doc, k))))) throw new CommandError(`E11000 duplicate key error collection: ${ns} index: ${ix.name}`, 11000, 'DuplicateKey');
    }
    const t = this.table(ns, true);
    this.db.prepare(`INSERT OR REPLACE INTO ${t} (id, doc) VALUES (?, ?)`).run(EJSON.stringify(doc._id), EJSON.stringify(doc, { relaxed: true }));
  }
  remove(ns, doc) {
    this.db.prepare(`DELETE FROM ${this.table(ns)} WHERE id = ?`).run(EJSON.stringify(doc._id));
  }
  drop(ns) {
    const t = this.table(ns);
    if (t) this.db.exec(`DROP TABLE ${t}`);
    this.db.prepare('DELETE FROM _indexes WHERE ns = ?').run(ns);
    return Boolean(t);
  }
}

// ------------------------------------------------------------------ commands
function runCommand(store, cmd, connectionId) {
  const name = Object.keys(cmd)[0];
  const db = cmd.$db ?? 'test';
  const ns = `${db}.${cmd[name]}`;
  const cursor = (docs, key = 'firstBatch') => ({ cursor: { id: 0n, ns, [key]: docs } });
  const find = (filter, sort) => sortDocs(store.all(ns).filter((d) => matches(d, filter)), sort);
  const upsert = (q, u) => {
    const doc = applyUpdate({ _id: new ObjectId(), ...upsertBase(q) }, u, true);
    store.save(ns, doc, true);
    return doc;
  };
  switch (name.toLowerCase()) {
    case 'hello':
    case 'ismaster':
      return { helloOk: true, isWritablePrimary: true, ismaster: true, maxBsonObjectSize: 16 * 1024 * 1024, maxMessageSizeBytes: 48_000_000, maxWriteBatchSize: 100_000, localTime: new Date(), logicalSessionTimeoutMinutes: 30, connectionId, minWireVersion: 0, maxWireVersion: 21, readOnly: false };
    case 'ping': case 'endsessions': case 'killcursors':
      return {};
    case 'buildinfo':
      return { version: '7.0.0-mongo-lite', versionArray: [7, 0, 0, 0], bits: 64, maxBsonObjectSize: 16 * 1024 * 1024 };
    case 'getmore':
      return cursor([], 'nextBatch');
    case 'insert': {
      const writeErrors = [];
      cmd.documents.forEach((doc, index) => {
        try {
          store.save(ns, { _id: new ObjectId(), ...doc }, true);
        } catch (err) {
          writeErrors.push({ index, code: err.code ?? 2, errmsg: err.message });
        }
      });
      return { n: cmd.documents.length - writeErrors.length, ...(writeErrors.length && { writeErrors }) };
    }
    case 'find': {
      const docs = find(cmd.filter, cmd.sort).slice(cmd.skip ?? 0);
      return cursor((cmd.limit ? docs.slice(0, Math.abs(cmd.limit)) : docs).map((d) => project(d, cmd.projection)));
    }
    case 'count':
      return { n: find(cmd.query).slice(cmd.skip ?? 0).slice(0, cmd.limit || undefined).length };
    case 'aggregate': {
      let docs = store.all(ns);
      for (const stage of cmd.pipeline) {
        const [op, arg] = Object.entries(stage)[0];
        if (op === '$match') docs = docs.filter((d) => matches(d, arg));
        else if (op === '$sort') docs = sortDocs(docs, arg);
        else if (op === '$skip') docs = docs.slice(arg);
        else if (op === '$limit') docs = docs.slice(0, arg);
        else if (op === '$count') docs = docs.length ? [{ [arg]: docs.length }] : [];
        else if (op === '$group' && typeof arg._id !== 'string') {
          const sum = (field, n) => docs.reduce((t, d) => t + (typeof n === 'string' ? Number(get(d, n.slice(1))) || 0 : n), 0);
          docs = docs.length ? [Object.fromEntries(Object.entries(arg).map(([k, v]) => [k, k === '_id' ? v : sum(k, v.$sum)]))] : [];
        } else throw new CommandError(`mongo-lite: unsupported aggregation stage ${op}`);
      }
      return cursor(docs);
    }
    case 'update': {
      let n = 0;
      const upserted = [];
      cmd.updates.forEach(({ q, u, upsert: up, multi }, index) => {
        const docs = find(q).slice(0, multi ? undefined : 1);
        for (const doc of docs) store.save(ns, applyUpdate(clone(doc), u, false), false), n++;
        if (!docs.length && up) upserted.push({ index, _id: upsert(q, u)._id });
      });
      return { n: n + upserted.length, nModified: n, ...(upserted.length && { upserted }) };
    }
    case 'findandmodify': {
      const [doc] = find(cmd.query, cmd.sort);
      if (cmd.remove) {
        if (doc) store.remove(ns, doc);
        return { lastErrorObject: { n: doc ? 1 : 0 }, value: doc ? project(doc, cmd.fields) : null };
      }
      if (!doc) {
        if (!cmd.upsert) return { lastErrorObject: { n: 0, updatedExisting: false }, value: null };
        const created = upsert(cmd.query, cmd.update);
        return { lastErrorObject: { n: 1, updatedExisting: false, upserted: created._id }, value: cmd.new ? project(created, cmd.fields) : null };
      }
      const updated = applyUpdate(clone(doc), cmd.update, false);
      store.save(ns, updated, false);
      return { lastErrorObject: { n: 1, updatedExisting: true }, value: project(cmd.new ? updated : doc, cmd.fields) };
    }
    case 'delete': {
      let n = 0;
      for (const { q, limit } of cmd.deletes) for (const doc of find(q).slice(0, limit ? 1 : undefined)) store.remove(ns, doc), n++;
      return { n };
    }
    case 'create':
      if (store.table(ns)) throw new CommandError(`Collection ${ns} already exists.`, 48, 'NamespaceExists');
      store.table(ns, true);
      return {};
    case 'createindexes':
      store.table(ns, true);
      for (const ix of cmd.indexes) store.db.prepare('INSERT OR REPLACE INTO _indexes (ns, name, spec) VALUES (?, ?, ?)').run(ns, ix.name, JSON.stringify({ key: ix.key, name: ix.name, unique: Boolean(ix.unique) }));
      return {};
    case 'listindexes':
      return cursor([{ v: 2, key: { _id: 1 }, name: '_id_' }, ...store.indexes(ns).map((ix) => ({ v: 2, ...ix }))]);
    case 'listcollections':
      return cursor(store.collections(db).map((c) => ({ name: c, type: 'collection', options: {}, info: { readOnly: false } })).filter((c) => matches(c, cmd.filter)));
    case 'drop':
      if (!store.drop(ns)) throw new CommandError('ns not found', 26, 'NamespaceNotFound');
      return { ns };
    case 'dropdatabase':
      for (const c of store.collections(db)) store.drop(`${db}.${c}`);
      return { dropped: db };
    default:
      throw new CommandError(`no such command: '${name}' (mongo-lite supports only basic CRUD)`, 59, 'CommandNotFound');
  }
}

// ------------------------------------------------------------------ wire protocol
function reply(store, connectionId, cmd) {
  try {
    return { ...runCommand(store, cmd, connectionId), ok: 1 };
  } catch (err) {
    if (!(err instanceof CommandError)) console.error('mongo-lite:', err);
    return { ok: 0, errmsg: err.message, code: err.code ?? 1, codeName: err.codeName ?? 'InternalError' };
  }
}

function frame(requestId, responseTo, opCode, body) {
  const header = Buffer.alloc(16);
  [16 + body.length, requestId, responseTo, opCode].forEach((v, i) => header.writeInt32LE(v, i * 4));
  return Buffer.concat([header, body]);
}

/** Starts the server; resolves with the `net.Server` once it is listening. */
export function startMongoLite({ port = 27017, host = '127.0.0.1', file = 'mongo-lite.sqlite' } = {}) {
  const store = new Store(file);
  let nextConnectionId = 1, nextRequestId = 1;
  const server = net.createServer((socket) => {
    const connectionId = nextConnectionId++;
    let pending = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= pending.readInt32LE(0)) {
        const msg = pending.subarray(0, pending.readInt32LE(0));
        pending = pending.subarray(msg.length);
        const requestId = msg.readInt32LE(4), opCode = msg.readInt32LE(12);
        if (opCode === OP_QUERY) {
          // Legacy OP_QUERY: only used for the initial handshake (hello / isMaster).
          const at = msg.indexOf(0, 20) + 1 + 8; // flags, collection name, numberToSkip, numberToReturn
          const res = BSON.serialize(reply(store, connectionId, BSON.deserialize(msg.subarray(at, at + msg.readInt32LE(at)))));
          const head = Buffer.alloc(20);
          head.writeInt32LE(1, 16); // numberReturned (responseFlags, cursorID, startingFrom stay 0)
          socket.write(frame(nextRequestId++, requestId, OP_REPLY, Buffer.concat([head, res])));
        } else if (opCode === OP_MSG) {
          const flags = msg.readUInt32LE(16), end = msg.length - (flags & 1 ? 4 : 0);
          let cmd = {};
          for (let at = 20; at < end; ) {
            const kind = msg[at++], size = msg.readInt32LE(at);
            if (kind === 0) cmd = BSON.deserialize(msg.subarray(at, at + size));
            else {
              // kind 1: a named sequence of documents (e.g. insert's `documents`)
              const nameEnd = msg.indexOf(0, at + 4), docs = [];
              for (let p = nameEnd + 1; p < at + size; p += msg.readInt32LE(p)) docs.push(BSON.deserialize(msg.subarray(p, p + msg.readInt32LE(p))));
              cmd[msg.toString('utf8', at + 4, nameEnd)] = docs;
            }
            at += size;
          }
          const res = reply(store, connectionId, cmd);
          if (!(flags & 2)) socket.write(frame(nextRequestId++, requestId, OP_MSG, Buffer.concat([Buffer.alloc(5), BSON.serialize(res)]))); // 2 = moreToCome
        } else {
          socket.destroy(new Error(`mongo-lite: unsupported opCode ${opCode}`));
        }
      }
    });
  });
  return new Promise((resolve, reject) => server.once('error', reject).listen(port, host, () => resolve(server)));
}
