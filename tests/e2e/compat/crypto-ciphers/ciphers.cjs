// crypto.createCipheriv / createDecipheriv: AES in every supported mode, round trips, errors, encodings.
// expected.txt is the output of Node itself.
const c = require('crypto');
const out = [];
const t = (name, f) => { try { out.push(name + ' ' + f()); } catch (e) { out.push(name + ' ERR ' + e.constructor.name + ' ' + e.code + ' ' + e.message); } };
const key = (n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255));
const data = Buffer.from(Array.from({ length: 77 }, (_, i) => (i * 13 + 5) & 255));
for (const bits of [128, 192, 256]) for (const mode of ['ecb', 'cbc', 'cfb', 'ofb', 'ctr', 'gcm']) {
  const alg = `aes-${bits}-${mode}`;
  const iv = mode === 'ecb' ? null : key(mode === 'gcm' ? 12 : 16);
  for (const len of [0, 5, 16, 32, 77]) t(`${alg} ${len}`, () => {
    const ci = c.createCipheriv(alg, key(bits / 8), iv);
    if (mode === 'gcm') ci.setAAD(Buffer.from('hello aad'));
    const parts = [ci.update(data.subarray(0, Math.min(len, 7))), ci.update(data.subarray(Math.min(len, 7), len)), ci.final()];
    const enc = Buffer.concat(parts);
    const tag = mode === 'gcm' ? ci.getAuthTag().toString('hex') : '';
    const de = c.createDecipheriv(alg, key(bits / 8), iv);
    if (mode === 'gcm') { de.setAAD(Buffer.from('hello aad')); de.setAuthTag(Buffer.from(tag, 'hex')); }
    const dec = Buffer.concat([de.update(enc.subarray(0, 3)), de.update(enc.subarray(3)), de.final()]);
    return enc.toString('hex') + ' ' + tag + ' ' + dec.equals(data.subarray(0, len));
  });
}
t('gcm iv 16', () => { const ci = c.createCipheriv('aes-128-gcm', key(16), key(16)); return ci.update(data).toString('hex') + ci.final('hex') + ci.getAuthTag().toString('hex'); });
t('gcm iv 7 tag 8', () => { const ci = c.createCipheriv('aes-256-gcm', key(32), key(7), { authTagLength: 8 }); return ci.update('héllo wörld', 'utf8', 'base64') + ci.final('base64') + ' ' + ci.getAuthTag().toString('hex'); });
t('gcm bad tag', () => { const d = c.createDecipheriv('aes-128-gcm', key(16), key(12)); d.setAuthTag(Buffer.alloc(16)); d.update(data); return d.final(); });
t('cbc nopad', () => { const ci = c.createCipheriv('aes-128-cbc', key(16), key(16)).setAutoPadding(false); return ci.update(data.subarray(0, 32), null, 'hex') + ci.final('hex'); });
t('cbc nopad bad', () => { const ci = c.createCipheriv('aes-128-cbc', key(16), key(16)).setAutoPadding(false); ci.update(data.subarray(0, 31)); return ci.final('hex'); });
t('cbc bad decrypt', () => { const d = c.createDecipheriv('aes-128-cbc', key(16), key(16)); d.update(data.subarray(0, 32)); return d.final(); });
t('cbc decrypt nopad', () => { const d = c.createDecipheriv('aes-128-cbc', key(16), key(16)).setAutoPadding(false); return d.update(data.subarray(0, 32), null, 'hex') + d.final('hex'); });
t('aes256 alias', () => c.createCipheriv('AES256', key(32), key(16)).final('hex'));
t('base64 split', () => { const ci = c.createCipheriv('aes-128-ctr', key(16), key(16)); return ci.update('a', 'utf8', 'base64') + ci.update('bcdefgh', 'utf8', 'base64') + ci.final('base64'); });
t('utf8 out split', () => { const k = key(16), iv = key(16); const e = c.createCipheriv('aes-128-ctr', k, iv).update('日本語テキスト'); const d = c.createDecipheriv('aes-128-ctr', k, iv); return d.update(e.subarray(0, 4), undefined, 'utf8') + '|' + d.update(e.subarray(4), undefined, 'utf8') + d.final('utf8'); });
t('ctr wrap', () => c.createCipheriv('aes-128-ctr', key(16), Buffer.alloc(16, 255)).update(data).toString('hex'));
t('unknown', () => c.createCipheriv('aes-128-xyz', key(16), key(16)));
t('keylen', () => c.createCipheriv('aes-128-cbc', key(15), key(16)));
t('ivlen', () => c.createCipheriv('aes-128-cbc', key(16), key(12)));
t('ecb iv', () => c.createCipheriv('aes-128-ecb', key(16), key(16)));
t('getAuthTag early', () => c.createCipheriv('aes-128-gcm', key(16), key(12)).getAuthTag());
t('final twice', () => { const ci = c.createCipheriv('aes-128-cbc', key(16), key(16)); ci.final(); return ci.final(); });
t('update after final', () => { const ci = c.createCipheriv('aes-128-cbc', key(16), key(16)); ci.final(); return ci.update('x'); });
t('taglen', () => c.createCipheriv('aes-128-gcm', key(16), key(12), { authTagLength: 3 }));
t('keyobject', () => c.createCipheriv('aes-128-cbc', c.createSecretKey(key(16)), key(16)).final('hex'));
t('getCiphers', () => ['aes-128-gcm', 'aes256', 'aes-192-ctr'].every((x) => c.getCiphers().includes(x)));
const s = c.createCipheriv('aes-128-cbc', key(16), key(16)); const chunks = []; s.on('data', (d) => chunks.push(d)); s.on('end', () => { out.push('stream ' + Buffer.concat(chunks).toString('hex')); console.log(out.join('\n')); }); s.write(data.subarray(0, 10)); s.end(data.subarray(10));
