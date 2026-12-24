// Node.js `diagnostics_channel` module (browser-compatible).

function invalidArgType(name, expected, value) {
  const received =
    value == null ? String(value) : typeof value === 'function' ? `function ${value.name}` : `type ${typeof value} (${String(value)})`;
  const err = new TypeError(`The "${name}" argument must be ${expected}. Received ${received}`);
  err.code = 'ERR_INVALID_ARG_TYPE';
  return err;
}

function validateFunction(fn, name) {
  if (typeof fn !== 'function') throw invalidArgType(name, 'of type function', fn);
}

function reportError(err) {
  const p = globalThis.process;
  const thrower = () => {
    throw err;
  };
  if (p && typeof p.nextTick === 'function') p.nextTick(thrower);
  else setTimeout(thrower, 0);
}

const defaultTransform = (data) => data;

function wrapStoreRun(store, data, next, transform = defaultTransform) {
  return () => {
    let newStore;
    try {
      newStore = transform(data);
    } catch (err) {
      reportError(err);
      return next();
    }
    return store.run(newStore, next);
  };
}

export class Channel {
  constructor(name) {
    this._subscribers = [];
    this._stores = new Map();
    this.name = name;
  }

  get hasSubscribers() {
    return this._subscribers.length > 0 || this._stores.size > 0;
  }

  subscribe(subscription) {
    validateFunction(subscription, 'subscription');
    // Copy-on-write so publish iteration is stable.
    this._subscribers = [...this._subscribers, subscription];
  }

  unsubscribe(subscription) {
    const index = this._subscribers.indexOf(subscription);
    if (index === -1) return false;
    const next = this._subscribers.slice();
    next.splice(index, 1);
    this._subscribers = next;
    return true;
  }

  bindStore(store, transform) {
    if (transform !== undefined) validateFunction(transform, 'transform');
    this._stores.set(store, transform);
  }

  unbindStore(store) {
    if (!this._stores.has(store)) return false;
    this._stores.delete(store);
    return true;
  }

  publish(data) {
    const subscribers = this._subscribers;
    for (let i = 0; i < subscribers.length; i++) {
      try {
        const onMessage = subscribers[i];
        onMessage(data, this.name);
      } catch (err) {
        reportError(err);
      }
    }
  }

  /**
   * Node 26: enter every bound store (through its transform), publish `data`, and return a scope
   * that restores the stores when disposed (`using scope = channel.withStoreScope(data)`).
   */
  withStoreScope(data) {
    return new RunStoresScope(this, data);
  }

  runStores(data, fn, thisArg, ...args) {
    if (this._stores.size === 0) {
      if (this._subscribers.length > 0) this.publish(data);
      return Reflect.apply(fn, thisArg, args);
    }
    let run = () => {
      this.publish(data);
      return Reflect.apply(fn, thisArg, args);
    };
    for (const [store, transform] of this._stores) {
      run = wrapStoreRun(store, data, run, transform);
    }
    return run();
  }
}

const channels = new Map();

export function channel(name) {
  const existing = channels.get(name);
  if (existing) return existing;
  if (typeof name !== 'string' && typeof name !== 'symbol') {
    throw invalidArgType('channel', 'of type string or symbol', name);
  }
  const ch = new Channel(name);
  channels.set(name, ch);
  return ch;
}

export function subscribe(name, subscription) {
  channel(name).subscribe(subscription);
}

export function unsubscribe(name, subscription) {
  return channel(name).unsubscribe(subscription);
}

export function hasSubscribers(name) {
  const ch = channels.get(name);
  if (!ch) return false;
  return ch.hasSubscribers;
}

// ---------------------------------------------------------------------------
// TracingChannel
// ---------------------------------------------------------------------------
const traceEvents = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'];

function assertChannel(value, name) {
  if (!(value instanceof Channel)) throw invalidArgType(name, 'an instance of Channel', value);
}

// ---------------------------------------------------------------- scopes (Node 26)
class RunStoresScope {
  #scopes = [];

  constructor(activeChannel, data) {
    for (const [store, transform] of activeChannel._stores) {
      let value = data;
      if (transform) {
        try {
          value = transform(data);
        } catch (err) {
          reportError(err);
          continue;
        }
      }
      this.#scopes.push(store.withScope(value));
    }
    activeChannel.publish(data);
  }

  [Symbol.dispose]() {
    const scopes = this.#scopes;
    this.#scopes = [];
    for (let i = scopes.length - 1; i >= 0; i--) scopes[i][Symbol.dispose]();
  }
}

function channelFromMap(nameOrChannels, name, className) {
  if (typeof nameOrChannels === 'string') return channel(`tracing:${nameOrChannels}:${name}`);
  if (typeof nameOrChannels === 'object' && nameOrChannels !== null) {
    const ch = nameOrChannels[name];
    assertChannel(ch, `nameOrChannels.${name}`);
    return ch;
  }
  throw invalidArgType('nameOrChannels', `of type string or an instance of ${className} or Object`, nameOrChannels);
}

const boundedEvents = ['start', 'end'];

class BoundedChannelScope {
  #context;
  #end;
  #scope;

  constructor(bounded, context) {
    if (!bounded.hasSubscribers) return;
    this.#context = context;
    this.#end = bounded.end;
    this.#scope = new RunStoresScope(bounded.start, context);
  }

  [Symbol.dispose]() {
    if (!this.#scope) return;
    this.#end.publish(this.#context);
    this.#scope[Symbol.dispose]();
    this.#scope = undefined;
  }
}

/** Node 26: a start/end channel pair; `run()`/`withScope()` publish around a synchronous call. */
export class BoundedChannel {
  constructor(nameOrChannels) {
    for (const e of boundedEvents) Object.defineProperty(this, e, { value: channelFromMap(nameOrChannels, e, 'BoundedChannel') });
  }

  get hasSubscribers() {
    return this.start?.hasSubscribers || this.end?.hasSubscribers;
  }

  subscribe(handlers) {
    for (const e of boundedEvents) if (handlers[e]) this[e]?.subscribe(handlers[e]);
  }

  unsubscribe(handlers) {
    let done = true;
    for (const e of boundedEvents) if (handlers[e] && !this[e]?.unsubscribe(handlers[e])) done = false;
    return done;
  }

  withScope(context = {}) {
    return new BoundedChannelScope(this, context);
  }

  run(context, fn, thisArg, ...args) {
    context ??= {};
    const scope = this.withScope(context);
    try {
      return Reflect.apply(fn, thisArg, args);
    } finally {
      scope[Symbol.dispose]();
    }
  }
}

export function boundedChannel(nameOrChannels) {
  return new BoundedChannel(nameOrChannels);
}

export class TracingChannel {
  constructor(nameOrChannels) {
    if (typeof nameOrChannels === 'string') {
      for (const event of traceEvents) {
        this[event] = channel(`tracing:${nameOrChannels}:${event}`);
      }
    } else if (nameOrChannels !== null && typeof nameOrChannels === 'object') {
      for (const event of traceEvents) {
        const ch = nameOrChannels[event];
        assertChannel(ch, `nameOrChannels.${event}`);
        this[event] = ch;
      }
    } else {
      throw invalidArgType('nameOrChannels', 'of type string or an instance of TracingChannel or Object', nameOrChannels);
    }
  }

  get hasSubscribers() {
    return (
      this.start.hasSubscribers ||
      this.end.hasSubscribers ||
      this.asyncStart.hasSubscribers ||
      this.asyncEnd.hasSubscribers ||
      this.error.hasSubscribers
    );
  }

  subscribe(handlers) {
    for (const name of traceEvents) {
      if (!handlers[name]) continue;
      this[name]?.subscribe(handlers[name]);
    }
  }

  unsubscribe(handlers) {
    let done = true;
    for (const name of traceEvents) {
      if (!handlers[name]) continue;
      if (!this[name]?.unsubscribe(handlers[name])) done = false;
    }
    return done;
  }

  traceSync(fn, context = {}, thisArg, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    const { start, end, error } = this;
    return start.runStores(context, () => {
      try {
        const result = Reflect.apply(fn, thisArg, args);
        context.result = result;
        return result;
      } catch (err) {
        context.error = err;
        error.publish(context);
        throw err;
      } finally {
        end.publish(context);
      }
    });
  }

  tracePromise(fn, context = {}, thisArg, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    const { start, end, asyncStart, asyncEnd, error } = this;
    function reject(err) {
      context.error = err;
      error.publish(context);
      asyncStart.publish(context);
      asyncEnd.publish(context);
      return Promise.reject(err);
    }
    function resolve(result) {
      context.result = result;
      asyncStart.publish(context);
      asyncEnd.publish(context);
      return result;
    }
    return start.runStores(context, () => {
      try {
        let promise = Reflect.apply(fn, thisArg, args);
        if (!(promise instanceof Promise)) promise = Promise.resolve(promise);
        return promise.then(resolve, reject);
      } catch (err) {
        context.error = err;
        error.publish(context);
        throw err;
      } finally {
        end.publish(context);
      }
    });
  }

  traceCallback(fn, position = -1, context = {}, thisArg, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args);
    const { start, end, asyncStart, asyncEnd, error } = this;
    function wrappedCallback(err, res) {
      if (err) {
        context.error = err;
        error.publish(context);
      } else {
        context.result = res;
      }
      return asyncStart.runStores(context, () => {
        try {
          return Reflect.apply(callback, this, arguments);
        } finally {
          asyncEnd.publish(context);
        }
      });
    }
    const callback = args.at(position);
    validateFunction(callback, 'callback');
    args.splice(position, 1, wrappedCallback);
    return start.runStores(context, () => {
      try {
        return Reflect.apply(fn, thisArg, args);
      } catch (err) {
        context.error = err;
        error.publish(context);
        throw err;
      } finally {
        end.publish(context);
      }
    });
  }
}

export function tracingChannel(nameOrChannels) {
  return new TracingChannel(nameOrChannels);
}

export default {
  channel,
  hasSubscribers,
  subscribe,
  unsubscribe,
  tracingChannel,
  boundedChannel,
  Channel,
  BoundedChannel,
};
