// AES block cipher (FIPS 197) and GCM's GHASH (NIST SP 800-38D), for crypto.createCipheriv /
// createDecipheriv. Synchronous like Node's, so WebCrypto (async only) cannot be used.

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
const xtime = (a) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
const gmul = (a, b) => {
  let r = 0;
  for (; b; b >>= 1, a = xtime(a)) if (b & 1) r ^= a;
  return r;
};
{
  // the S-box is the multiplicative inverse in GF(2^8) followed by an affine transform
  const rotl = (x, n) => ((x << n) | (x >> (8 - n))) & 0xff;
  let p = 1;
  let q = 1;
  do {
    p = p ^ xtime(p); // p * 3
    q ^= q << 1; // q / 3
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    SBOX[p] = q ^ rotl(q, 1) ^ rotl(q, 2) ^ rotl(q, 3) ^ rotl(q, 4) ^ 0x63;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;
}
const table = (n) => Uint8Array.from({ length: 256 }, (_, i) => gmul(i, n));
const [M2, M3, M9, M11, M13, M14] = [2, 3, 9, 11, 13, 14].map(table);

/** Round keys for a 16, 24 or 32 byte key. */
export function expandKey(key) {
  const nk = key.length / 4;
  const nr = nk + 6;
  const w = new Uint8Array(16 * (nr + 1));
  w.set(key);
  let rcon = 1;
  for (let i = nk; i < 4 * (nr + 1); i++) {
    let t0 = w[4 * i - 4];
    let t1 = w[4 * i - 3];
    let t2 = w[4 * i - 2];
    let t3 = w[4 * i - 1];
    if (i % nk === 0) {
      [t0, t1, t2, t3] = [SBOX[t1] ^ rcon, SBOX[t2], SBOX[t3], SBOX[t0]];
      rcon = xtime(rcon);
    } else if (nk > 6 && i % nk === 4) {
      [t0, t1, t2, t3] = [SBOX[t0], SBOX[t1], SBOX[t2], SBOX[t3]];
    }
    const j = 4 * (i - nk);
    w[4 * i] = w[j] ^ t0;
    w[4 * i + 1] = w[j + 1] ^ t1;
    w[4 * i + 2] = w[j + 2] ^ t2;
    w[4 * i + 3] = w[j + 3] ^ t3;
  }
  return { w, nr };
}

const addRoundKey = (s, w, round) => {
  for (let i = 0; i < 16; i++) s[i] ^= w[16 * round + i];
};

/** Encrypt one 16-byte block of `src` at `off` into `dst` at `doff`. */
export function encryptBlock({ w, nr }, src, off, dst, doff) {
  const s = src.slice(off, off + 16);
  const t = new Uint8Array(16);
  addRoundKey(s, w, 0);
  for (let round = 1; round <= nr; round++) {
    // SubBytes + ShiftRows: row r moves left by r columns
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[r + 4 * c] = SBOX[s[r + 4 * ((c + r) & 3)]];
    if (round < nr) {
      for (let c = 0; c < 16; c += 4) {
        const [a0, a1, a2, a3] = [t[c], t[c + 1], t[c + 2], t[c + 3]];
        s[c] = M2[a0] ^ M3[a1] ^ a2 ^ a3;
        s[c + 1] = a0 ^ M2[a1] ^ M3[a2] ^ a3;
        s[c + 2] = a0 ^ a1 ^ M2[a2] ^ M3[a3];
        s[c + 3] = M3[a0] ^ a1 ^ a2 ^ M2[a3];
      }
    } else s.set(t);
    addRoundKey(s, w, round);
  }
  dst.set(s, doff);
}

/** Decrypt one 16-byte block of `src` at `off` into `dst` at `doff`. */
export function decryptBlock({ w, nr }, src, off, dst, doff) {
  const s = src.slice(off, off + 16);
  const t = new Uint8Array(16);
  addRoundKey(s, w, nr);
  for (let round = nr - 1; round >= 0; round--) {
    // InvShiftRows + InvSubBytes
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[r + 4 * ((c + r) & 3)] = INV_SBOX[s[r + 4 * c]];
    s.set(t);
    addRoundKey(s, w, round);
    if (round > 0) {
      for (let c = 0; c < 16; c += 4) {
        const [a0, a1, a2, a3] = [s[c], s[c + 1], s[c + 2], s[c + 3]];
        s[c] = M14[a0] ^ M11[a1] ^ M13[a2] ^ M9[a3];
        s[c + 1] = M9[a0] ^ M14[a1] ^ M11[a2] ^ M13[a3];
        s[c + 2] = M13[a0] ^ M9[a1] ^ M14[a2] ^ M11[a3];
        s[c + 3] = M11[a0] ^ M13[a1] ^ M9[a2] ^ M14[a3];
      }
    }
  }
  dst.set(s, doff);
}

// ---------------------------------------------------------------- GHASH over GF(2^128)
const R = 0xe1n << 120n;
const toBig = (b, off = 0) => {
  let x = 0n;
  for (let i = 0; i < 16; i++) x = (x << 8n) | BigInt(b[off + i] ?? 0);
  return x;
};
export const bigToBytes = (x) => {
  const b = new Uint8Array(16);
  for (let i = 15; i >= 0; i--, x >>= 8n) b[i] = Number(x & 0xffn);
  return b;
};
const mulH = (x, h) => {
  let z = 0n;
  let v = h;
  for (let i = 127; i >= 0; i--) {
    if ((x >> BigInt(i)) & 1n) z ^= v;
    v = v & 1n ? (v >> 1n) ^ R : v >> 1n;
  }
  return z;
};

/** Incremental GHASH: feed bytes with update(), pad to a block with pad(). */
export class Ghash {
  constructor(h) {
    this.h = toBig(h);
    this.y = 0n;
    this.buf = new Uint8Array(16);
    this.n = 0;
  }
  update(data) {
    for (let i = 0; i < data.length; i++) {
      this.buf[this.n++] = data[i];
      if (this.n === 16) this.pad();
    }
  }
  pad() {
    if (this.n === 0) return;
    this.buf.fill(0, this.n);
    this.y = mulH(this.y ^ toBig(this.buf), this.h);
    this.n = 0;
  }
  /** Close with the bit lengths of the AAD and the ciphertext; returns the hash (16 bytes). */
  finish(aadLen, dataLen) {
    this.pad();
    this.y = mulH(this.y ^ ((BigInt(aadLen) * 8n) << 64n) ^ (BigInt(dataLen) * 8n), this.h);
    return bigToBytes(this.y);
  }
}
