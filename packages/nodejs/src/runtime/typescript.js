// Worker side of TypeScript type stripping (Node 23.6+/26 default). The kernel worker owns the
// stripper (amaro, see src/typescript.js); this asks it synchronously through a host syscall.
import { hostSysRaw, textDecoder, textEncoder } from './rt.js';
import process from './process-core.js';

export function isTypeScriptFile(p) {
  return /\.[cm]?ts$/.test(p) && !/\.d\.[cm]?ts$/.test(p);
}

/** 'strip' (default), 'transform' (--experimental-transform-types) or false (--no-experimental-strip-types). */
export function typeScriptMode() {
  return process.features.typescript;
}

function nodeModulesError(filename) {
  const e = new Error(`Stripping types is currently unsupported for files under node_modules, for "${filename}"`);
  e.code = 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING';
  return e;
}

/** Strip the types of a TypeScript module source the way Node's loader does. */
export function stripModuleTypes(source, filename) {
  if (filename.split('/').includes('node_modules')) throw nodeModulesError(filename);
  const mode = typeScriptMode() === 'transform' ? 'transform' : 'strip-only';
  const { value, bin } = hostSysRaw('stripTypes', { filename, mode, sourceMap: mode === 'transform' }, textEncoder.encode(source));
  let code = textDecoder.decode(bin);
  if (value?.map) code += `\n\n//# sourceMappingURL=data:application/json;base64,${btoa(unescape(encodeURIComponent(value.map)))}`;
  return code;
}

/** Strip `code` ('strip' | 'transform'), without the public API's warning and validation. */
export function stripSource(code, mode = 'strip', filename = '') {
  return textDecoder.decode(hostSysRaw('stripTypes', { filename, mode: mode === 'transform' ? 'transform' : 'strip-only', sourceMap: false }, textEncoder.encode(code)).bin);
}

let warned = false;
/** `module.stripTypeScriptTypes(code[, { mode, sourceMap, sourceUrl }])`. */
export function stripTypeScriptTypes(code, options = {}) {
  if (typeof code !== 'string') {
    const e = new TypeError(`The "code" argument must be of type string. Received ${code === null ? 'null' : typeof code}`);
    e.code = 'ERR_INVALID_ARG_TYPE';
    throw e;
  }
  const { mode = 'strip', sourceMap = false, sourceUrl = '' } = options ?? {};
  if (mode !== 'strip' && mode !== 'transform') {
    const e = new TypeError(`The property 'options.mode' must be one of: 'strip', 'transform'. Received '${mode}'`);
    e.code = 'ERR_INVALID_ARG_VALUE';
    throw e;
  }
  if (mode === 'strip' && sourceMap) {
    const e = new TypeError("The property 'options.sourceMap' must be false when 'options.mode' is 'strip'. Received true");
    e.code = 'ERR_INVALID_ARG_VALUE';
    throw e;
  }
  if (!warned) {
    warned = true;
    process.emitWarning('stripTypeScriptTypes is an experimental feature and might change at any time', 'ExperimentalWarning');
  }
  const { value, bin } = hostSysRaw('stripTypes', { filename: sourceUrl, mode: mode === 'transform' ? 'transform' : 'strip-only', sourceMap: !!sourceMap }, textEncoder.encode(code));
  let out = textDecoder.decode(bin);
  if (value?.map) out += `\n\n//# sourceMappingURL=data:application/json;base64,${btoa(unescape(encodeURIComponent(value.map)))}`;
  if (sourceUrl) out += `\n\n//# sourceURL=${sourceUrl}`;
  return out;
}
