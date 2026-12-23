// Child side of a Node IPC channel (child_process.fork / stdio 'ipc').
// The parent sets NODE_CHANNEL_FD; the kernel routes `ipcSend` / `ipcDisconnect` messages between
// the two processes. Payloads are JSON text (Node's default 'json' serialization), or, when the
// parent asked for `serialization: 'advanced'`, structured clone data (./structured.js).
import { msg, on, ref, unref } from './rt.js';
import { serialize, deserialize } from './structured.js';

const toUtf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();
/** Encode an IPC message for the channel's serialization mode ('json' or 'advanced'). */
export function encodeIpc(mode, value) {
  return mode === 'advanced' ? serialize(value) : toUtf8.encode(JSON.stringify(value));
}
export function decodeIpc(mode, bytes) {
  return mode === 'advanced' ? deserialize(bytes) : JSON.parse(fromUtf8.decode(bytes));
}

export function installIpc(process) {
  if (process.env.NODE_CHANNEL_FD === undefined) return;
  // Like Node: the variables are consumed at startup so grandchildren don't inherit the channel.
  const mode = process.env.NODE_CHANNEL_SERIALIZATION_MODE === 'advanced' ? 'advanced' : 'json';
  delete process.env.NODE_CHANNEL_FD;
  delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;
  let connected = true;
  // Node keeps the event loop alive while the channel has 'message'/'disconnect' listeners,
  // unless process.channel.unref() was called.
  let refd = false;
  let unrefRequested = false;
  const listening = () => process.listenerCount('message') + process.listenerCount('disconnect') > 0;
  const syncRef = () => {
    const want = connected && !unrefRequested && listening();
    if (want && !refd) {
      refd = true;
      ref();
    } else if (!want && refd) {
      refd = false;
      unref();
    }
  };

  const channel = {
    ref() {
      unrefRequested = false;
      syncRef();
    },
    unref() {
      unrefRequested = true;
      syncRef();
    },
    hasRef: () => refd,
  };

  const closed = () => {
    if (!connected) return;
    connected = false;
    process.connected = false;
    process.channel = undefined;
    syncRef();
    process.emit('disconnect');
  };

  Object.assign(process, {
    connected: true,
    channel,
    send(message, handle, options, cb) {
      if (typeof handle === 'function') [cb, handle] = [handle, undefined];
      else if (typeof options === 'function') [cb, options] = [options, undefined];
      if (!connected) {
        const e = new Error('Channel closed');
        e.code = 'ERR_IPC_CHANNEL_CLOSED';
        if (cb) process.nextTick(cb, e);
        else process.nextTick(() => process.emit('error', e));
        return false;
      }
      msg('ipcSend', {}, encodeIpc(mode, message));
      if (cb) process.nextTick(cb, null);
      return true;
    },
    disconnect() {
      if (!connected) {
        const e = new Error('IPC channel is already disconnected');
        e.code = 'ERR_IPC_DISCONNECTED';
        throw e;
      }
      msg('ipcDisconnect', {});
      process.nextTick(closed);
    },
  });

  // Messages can arrive before the main script has registered a listener (in Node the script
  // runs before the event loop processes the channel), so hold them until someone listens.
  const early = [];
  process.on('newListener', (name) => {
    if (name === 'message' || name === 'disconnect') queueMicrotask(syncRef);
    if (name === 'message' && early.length) {
      process.nextTick(() => {
        for (const v of early.splice(0)) process.emit('message', v, undefined);
      });
    }
  });
  process.on('removeListener', (name) => {
    if (name === 'message' || name === 'disconnect') queueMicrotask(syncRef);
  });

  on('ipc', (_m, bin) => {
    if (!connected) return;
    let value;
    try {
      value = decodeIpc(mode, bin);
    } catch {
      return;
    }
    if (process.listenerCount('message') === 0 && early.length < 10000) early.push(value);
    else process.emit('message', value, undefined);
  });
  on('ipcDisconnect', () => closed());
}
