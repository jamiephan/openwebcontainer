const b = Buffer.from('hello world hello');
const u = new Uint8Array([0x6c, 0x6f]);
const out = [b.indexOf(u), b.lastIndexOf(u), b.includes(u), b.indexOf(new Uint8Array(0)), b.indexOf(''), b.indexOf('', 5), b.indexOf('', 99), b.indexOf('', -3), b.lastIndexOf(''), b.lastIndexOf('', 4), b.indexOf(Buffer.alloc(0), 3), b.indexOf('world'), b.indexOf(0x6f, 5), b.lastIndexOf('hello'), b.includes('xyz'), b.indexOf(new Uint8Array([0x77]).subarray(0, 1))];
console.log(JSON.stringify(out));
