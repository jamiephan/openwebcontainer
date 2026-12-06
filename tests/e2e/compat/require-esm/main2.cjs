const lib = require('./lib.mjs');
console.log('keys', Object.keys(lib).join(','));
console.log('Thing', lib.default.hi(), lib.aDefault(), lib.reX, lib.onlyNamed, Object.keys(lib.starNs));
console.log('structured', lib.structured, lib.first, 'shadow', lib.shadow);
console.log('live', lib.live(), lib.live(), 'shorthand', JSON.stringify(lib.objShorthand));
console.log('meta', JSON.stringify(lib.meta));
console.log('misc', JSON.stringify(lib.misc));
console.log('anon', require('./anon.mjs').default(), 'expr', require('./expr.mjs').default);
lib.viaDynamic().then((v) => console.log('dynamic', v));
try { require('./missing-dep.mjs'); } catch (e) { console.log('missing', e.code); }
