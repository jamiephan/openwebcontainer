// hashlib.pbkdf2_hmac() and scrypt(), which Python takes from OpenSSL. Pyodide leaves OpenSSL out.
import { pbkdf2Sync } from 'node:crypto';

export { pbkdf2Sync };

const rotl = (x, n) => (x << n) | (x >>> (32 - n));

/** The Salsa20/8 core, in place on 16 words. */
function salsa(b) {
  const x = b.slice();
  for (let i = 0; i < 4; i++) {
    // The four quarter-rounds of the columns, then those of the rows
    for (let k = 0; k < 8; k++) {
      const [p, q, r, s] = QUARTERS[k];
      x[q] ^= rotl((x[p] + x[s]) | 0, 7);
      x[r] ^= rotl((x[q] + x[p]) | 0, 9);
      x[s] ^= rotl((x[r] + x[q]) | 0, 13);
      x[p] ^= rotl((x[s] + x[r]) | 0, 18);
    }
  }
  for (let i = 0; i < 16; i++) b[i] += x[i];
}
const QUARTERS = [
  [0, 4, 8, 12], [5, 9, 13, 1], [10, 14, 2, 6], [15, 3, 7, 11],
  [0, 1, 2, 3], [5, 6, 7, 4], [10, 11, 8, 9], [15, 12, 13, 14],
];

/** RFC 7914. The caller has checked the parameters. */
export function scryptSync(password, salt, keylen, { N, r, p }) {
  const words = 32 * r;
  const block = pbkdf2Sync(password, salt, 1, p * 4 * words, 'sha256');
  const all = new Int32Array(new Uint8Array(block).buffer);
  const v = new Int32Array(N * words);
  const x = new Int32Array(16);
  const y = new Int32Array(words);
  const mix = (b) => {
    x.set(b.subarray(words - 16));
    for (let i = 0; i < 2 * r; i++) {
      for (let j = 0; j < 16; j++) x[j] ^= b[i * 16 + j];
      salsa(x);
      y.set(x, ((i >> 1) + (i & 1) * r) * 16);
    }
    b.set(y);
  };
  for (let i = 0; i < p; i++) {
    const b = all.subarray(i * words, (i + 1) * words);
    for (let n = 0; n < N; n++) {
      v.set(b, n * words);
      mix(b);
    }
    for (let n = 0; n < N; n++) {
      const at = (b[words - 16] & (N - 1)) * words;
      for (let j = 0; j < words; j++) b[j] ^= v[at + j];
      mix(b);
    }
  }
  return pbkdf2Sync(password, new Uint8Array(all.buffer), 1, keylen, 'sha256');
}
