// node:util/types — pure-JS brand checks for a browser/worker environment.
// Where the engine exposes a brand-checking accessor/method (e.g. Map#size,
// ArrayBuffer#byteLength) it is used, so spoofed Symbol.toStringTag values
// do not fool the checks. Proxies cannot be detected from JS (isProxy -> false).

const uncurry = (fn) => Function.prototype.call.bind(fn);
const getter = (proto, name) => {
  const d = Object.getOwnPropertyDescriptor(proto, name);
  return d && d.get ? uncurry(d.get) : undefined;
};
const tryCall = (fn, v) => {
  if (fn === undefined) return false;
  try { fn(v); return true; } catch { return false; }
};
const objToString = uncurry(Object.prototype.toString);
const tagOf = (v) => objToString(v).slice(8, -1);
const isObjLike = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');

const TypedArray = Object.getPrototypeOf(Uint8Array);
const typedArrayTag = getter(TypedArray.prototype, Symbol.toStringTag);
const mapSize = getter(Map.prototype, 'size');
const setSize = getter(Set.prototype, 'size');
const weakMapHas = uncurry(WeakMap.prototype.has);
const weakSetHas = uncurry(WeakSet.prototype.has);
const dateGetTime = uncurry(Date.prototype.getTime);
const regexpSource = getter(RegExp.prototype, 'source');
const abByteLength = getter(ArrayBuffer.prototype, 'byteLength');
const sabByteLength = typeof SharedArrayBuffer === 'function'
  ? getter(SharedArrayBuffer.prototype, 'byteLength') : undefined;
const dvByteLength = getter(DataView.prototype, 'byteLength');
const numberValueOf = uncurry(Number.prototype.valueOf);
const stringValueOf = uncurry(String.prototype.valueOf);
const booleanValueOf = uncurry(Boolean.prototype.valueOf);
const bigintValueOf = typeof BigInt === 'function' ? uncurry(BigInt.prototype.valueOf) : undefined;
const symbolValueOf = uncurry(Symbol.prototype.valueOf);
const weakRefDeref = typeof WeakRef === 'function' ? uncurry(WeakRef.prototype.deref) : undefined;

export function isTypedArray(v) {
  return isObjLike(v) && typedArrayTag(v) !== undefined;
}
const taCheck = (name) => (v) => isObjLike(v) && typedArrayTag(v) === name;
export const isUint8Array = taCheck('Uint8Array');
export const isUint8ClampedArray = taCheck('Uint8ClampedArray');
export const isUint16Array = taCheck('Uint16Array');
export const isUint32Array = taCheck('Uint32Array');
export const isInt8Array = taCheck('Int8Array');
export const isInt16Array = taCheck('Int16Array');
export const isInt32Array = taCheck('Int32Array');
export const isFloat16Array = taCheck('Float16Array');
export const isFloat32Array = taCheck('Float32Array');
export const isFloat64Array = taCheck('Float64Array');
export const isBigInt64Array = taCheck('BigInt64Array');
export const isBigUint64Array = taCheck('BigUint64Array');

export function isMap(v) { return isObjLike(v) && tryCall(mapSize, v); }
export function isSet(v) { return isObjLike(v) && tryCall(setSize, v); }
export function isWeakMap(v) {
  if (!isObjLike(v)) return false;
  try { weakMapHas(v, {}); return true; } catch { return false; }
}
export function isWeakSet(v) {
  if (!isObjLike(v)) return false;
  try { weakSetHas(v, {}); return true; } catch { return false; }
}
export function isDate(v) { return isObjLike(v) && tryCall(dateGetTime, v); }
export function isRegExp(v) {
  return isObjLike(v) && v !== RegExp.prototype && tryCall(regexpSource, v);
}
export function isArrayBuffer(v) { return isObjLike(v) && tryCall(abByteLength, v); }
export function isSharedArrayBuffer(v) { return isObjLike(v) && tryCall(sabByteLength, v); }
export function isAnyArrayBuffer(v) { return isArrayBuffer(v) || isSharedArrayBuffer(v); }
export function isDataView(v) { return isObjLike(v) && tryCall(dvByteLength, v); }
export function isArrayBufferView(v) { return ArrayBuffer.isView(v); }

export function isNumberObject(v) { return typeof v === 'object' && v !== null && tryCall(numberValueOf, v); }
export function isStringObject(v) { return typeof v === 'object' && v !== null && tryCall(stringValueOf, v); }
export function isBooleanObject(v) { return typeof v === 'object' && v !== null && tryCall(booleanValueOf, v); }
export function isBigIntObject(v) { return typeof v === 'object' && v !== null && tryCall(bigintValueOf, v); }
export function isSymbolObject(v) { return typeof v === 'object' && v !== null && tryCall(symbolValueOf, v); }
export function isBoxedPrimitive(v) {
  return isNumberObject(v) || isStringObject(v) || isBooleanObject(v) ||
    isBigIntObject(v) || isSymbolObject(v);
}

export function isPromise(v) {
  return isObjLike(v) && (v instanceof Promise || tagOf(v) === 'Promise') &&
    typeof v.then === 'function';
}

export function isNativeError(v) {
  if (!isObjLike(v)) return false;
  // Object.prototype.toString reports [object Error] only for objects with an
  // [[ErrorData]] internal slot (unless Symbol.toStringTag overrides it).
  if (objToString(v) === '[object Error]') return true;
  // A Symbol.toStringTag hides the slot; fall back to the prototype chain.
  return Symbol.toStringTag in v && v instanceof Error;
}

const fnTag = (v) => (typeof v === 'function' ? tagOf(v) : '');
export function isAsyncFunction(v) {
  const t = fnTag(v);
  return t === 'AsyncFunction' || t === 'AsyncGeneratorFunction';
}
export function isGeneratorFunction(v) {
  const t = fnTag(v);
  return t === 'GeneratorFunction' || t === 'AsyncGeneratorFunction';
}
export function isGeneratorObject(v) {
  if (!isObjLike(v) || typeof v === 'function') return false;
  const t = tagOf(v);
  return t === 'Generator' || t === 'AsyncGenerator';
}
export function isMapIterator(v) { return isObjLike(v) && tagOf(v) === 'Map Iterator'; }
export function isSetIterator(v) { return isObjLike(v) && tagOf(v) === 'Set Iterator'; }
export function isArgumentsObject(v) {
  return isObjLike(v) && objToString(v) === '[object Arguments]' && !(Symbol.toStringTag in v);
}
export function isModuleNamespaceObject(v) {
  return typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === null &&
    v[Symbol.toStringTag] === 'Module' && !Object.isExtensible(v);
}
export function isProxy() { return false; }
export function isExternal() { return false; }
export function isKeyObject(v) {
  return isObjLike(v) && typeof v.type === 'string' && typeof v.export === 'function' &&
    typeof v.equals === 'function' && v.constructor && /KeyObject$/.test(v.constructor.name || '');
}
export function isCryptoKey(v) {
  return typeof CryptoKey === 'function' && v instanceof CryptoKey;
}
export function isWeakRef(v) { return isObjLike(v) && tryCall(weakRefDeref, v); }

const types = {
  isAnyArrayBuffer, isArrayBuffer, isArgumentsObject, isArrayBufferView, isAsyncFunction,
  isBigInt64Array, isBigIntObject, isBigUint64Array, isBooleanObject, isBoxedPrimitive,
  isCryptoKey, isDataView, isDate, isExternal, isFloat16Array, isFloat32Array, isFloat64Array,
  isGeneratorFunction, isGeneratorObject, isInt8Array, isInt16Array, isInt32Array,
  isKeyObject, isMap, isMapIterator, isModuleNamespaceObject, isNativeError, isNumberObject,
  isPromise, isProxy, isRegExp, isSet, isSetIterator, isSharedArrayBuffer, isStringObject,
  isSymbolObject, isTypedArray, isUint8Array, isUint8ClampedArray, isUint16Array,
  isUint32Array, isWeakMap, isWeakSet,
};

export default types;
