const util = require('util');
const a = require('./a.mjs');
console.log('a keys', Object.keys(a), 'esModule', a.__esModule, 'tag', Object.prototype.toString.call(a), 'default()', a.default());
a.inc(); a.inc(); console.log('live counter', a.counter);
console.log('inspect', util.inspect(a));
console.log('b', require('./b.mjs'));
const c = require('./c.mjs'); console.log('c keys', Object.keys(c), 'esModule', c.__esModule, 'has', '__esModule' in c);
try { require('./tla.mjs'); } catch (e) { console.log('tla', e.code); }
console.log('same', require('./a.mjs') === a, 'cache', Object.keys(require.cache).some((k) => k.endsWith('a.mjs')));
console.log('features', process.features.require_module);
