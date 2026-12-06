// CommonJS: require() of TypeScript, errors with Node's codes, and module.stripTypeScriptTypes.
const util = require('./util.cts') as { double(x: number): number };
const { stripTypeScriptTypes } = require('node:module');
console.log(util.double(21), process.features.typescript);
for (const f of ['./bad-enum.ts', './node_modules/dep/index.ts']) {
  try {
    require(f);
  } catch (e: any) {
    console.log(f, e.name, e.code, e.message.split('\n')[0].replace(__dirname, '.'));
  }
}
console.log(JSON.stringify(stripTypeScriptTypes('let a: number = 1 as any;')));
