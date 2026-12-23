// node:stream — readable-stream v4 (a port of Node's own streams implementation) with
// working Web Streams interop.
import Stream from 'readable-stream/lib/stream.js';
import streamPromises from 'readable-stream/lib/stream/promises.js';
import { Buffer } from './buffer.js';

const { Readable, Writable, Duplex, Transform, PassThrough } = Stream;

Readable.fromWeb = function (rs, options = {}) {
  const reader = rs.getReader();
  const r = new Readable({
    objectMode: !!options.objectMode,
    highWaterMark: options.highWaterMark,
    encoding: options.encoding,
    signal: options.signal,
    async read() {
      try {
        const { done, value } = await reader.read();
        if (done) this.push(null);
        else this.push(options.objectMode ? value : Buffer.from(value));
      } catch (e) {
        this.destroy(e);
      }
    },
    destroy(err, cb) {
      reader.cancel(err).catch(() => {});
      cb(err);
    },
  });
  return r;
};

Readable.toWeb = function (readable) {
  return new ReadableStream({
    start(controller) {
      readable.on('data', (chunk) => {
        controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
        if (controller.desiredSize <= 0) readable.pause();
      });
      readable.on('end', () => controller.close());
      readable.on('error', (e) => controller.error(e));
    },
    pull() {
      readable.resume();
    },
    cancel(reason) {
      readable.destroy(reason);
    },
  });
};

Writable.fromWeb = function (ws, options = {}) {
  const writer = ws.getWriter();
  return new Writable({
    objectMode: !!options.objectMode,
    write(chunk, enc, cb) {
      writer.write(chunk).then(() => cb(), cb);
    },
    final(cb) {
      writer.close().then(() => cb(), cb);
    },
    destroy(err, cb) {
      writer.abort(err).catch(() => {});
      cb(err);
    },
  });
};

Writable.toWeb = function (writable) {
  return new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        writable.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
    },
    close() {
      return new Promise((resolve) => writable.end(resolve));
    },
    abort(reason) {
      writable.destroy(reason);
    },
  });
};

Duplex.fromWeb = function (pair, options) {
  const r = Readable.fromWeb(pair.readable, options);
  const w = Writable.fromWeb(pair.writable, options);
  return Duplex.from({ readable: r, writable: w });
};
Duplex.toWeb = function (duplex) {
  return { readable: Readable.toWeb(duplex), writable: Writable.toWeb(duplex) };
};

if (!Stream.promises) Stream.promises = streamPromises;
Stream.isReadable ||= (s) => !!(s && s.readable && !s.destroyed);
Stream.getDefaultHighWaterMark ||= (objectMode) => (objectMode ? 16 : 65536);
Stream.setDefaultHighWaterMark ||= () => {};

export default Stream;
export { Readable, Writable, Duplex, Transform, PassThrough };
export const Stream_ = Stream.Stream;
export { Stream_ as Stream };
export const pipeline = Stream.pipeline;
export const finished = Stream.finished;
export const addAbortSignal = Stream.addAbortSignal;
export const compose = Stream.compose;
export const destroy = Stream.destroy;
export const isDisturbed = Stream.isDisturbed;
export const isErrored = Stream.isErrored;
export const isReadable = Stream.isReadable;
export const getDefaultHighWaterMark = Stream.getDefaultHighWaterMark;
export const setDefaultHighWaterMark = Stream.setDefaultHighWaterMark;
export const promises = streamPromises;

/** stream.duplexPair([options]) (Node 22.6+): two connected Duplex sides. */
export function duplexPair(options) {
  const sides = [];
  const make = (i) =>
    new Duplex({
      ...options,
      read() {
        // The other side wrote while we were full: let it continue.
        const cb = this._owcResume;
        this._owcResume = null;
        cb?.();
      },
      write(chunk, encoding, cb) {
        const other = sides[1 - i];
        if (other.push(chunk, encoding)) cb();
        else other._owcResume = cb;
      },
      final(cb) {
        sides[1 - i].push(null);
        cb();
      },
    });
  sides.push(make(0), make(1));
  return sides;
}
Stream.duplexPair = duplexPair;

// stream/web
export const web = {
  ReadableStream: globalThis.ReadableStream,
  WritableStream: globalThis.WritableStream,
  TransformStream: globalThis.TransformStream,
  ReadableStreamDefaultReader: globalThis.ReadableStreamDefaultReader,
  ReadableStreamBYOBReader: globalThis.ReadableStreamBYOBReader,
  ReadableStreamBYOBRequest: globalThis.ReadableStreamBYOBRequest,
  ReadableByteStreamController: globalThis.ReadableByteStreamController,
  ReadableStreamDefaultController: globalThis.ReadableStreamDefaultController,
  WritableStreamDefaultWriter: globalThis.WritableStreamDefaultWriter,
  WritableStreamDefaultController: globalThis.WritableStreamDefaultController,
  TransformStreamDefaultController: globalThis.TransformStreamDefaultController,
  ByteLengthQueuingStrategy: globalThis.ByteLengthQueuingStrategy,
  CountQueuingStrategy: globalThis.CountQueuingStrategy,
  TextEncoderStream: globalThis.TextEncoderStream,
  TextDecoderStream: globalThis.TextDecoderStream,
  CompressionStream: globalThis.CompressionStream,
  DecompressionStream: globalThis.DecompressionStream,
};

// stream/consumers
async function collect(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : Buffer.from(c));
  return Buffer.concat(chunks);
}
export const consumers = {
  async arrayBuffer(s) {
    const b = await collect(s);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
  async blob(s) {
    return new Blob([await collect(s)]);
  },
  buffer: collect,
  /** Node 25+: the stream's contents as a Uint8Array. */
  async bytes(s) {
    const b = await collect(s);
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  },
  async json(s) {
    return JSON.parse((await collect(s)).toString('utf8'));
  },
  async text(s) {
    return (await collect(s)).toString('utf8');
  },
};
