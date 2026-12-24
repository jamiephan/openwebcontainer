"""hashlib's key derivation functions, which CPython takes from OpenSSL (src/kdf.js)."""

import hmac


def _buffer(value, name):
    if isinstance(value, str):
        raise TypeError(f"{name}: a bytes-like object is required, not 'str'")
    return memoryview(value).cast("B").hex()


def pbkdf2_hmac(hash_name, password, salt, iterations, dklen=None):
    from _owc import host
    if iterations < 1:
        raise ValueError("iteration value must be great than 0.")
    size = hmac.new(b"", digestmod=hash_name).digest_size  # ValueError for unknown names
    if dklen is None:
        dklen = size
    if dklen < 1:
        raise ValueError("key length must be greater than 0.")
    result = host.pbkdf2(hash_name, _buffer(password, "password"), _buffer(salt, "salt"), iterations, dklen)
    if result:
        return bytes.fromhex(result)
    # RFC 8018 in Python: slow, for the hashes that hardly anyone uses here
    key = b""
    while len(key) < dklen:
        block = hmac.digest(password, bytes(salt) + (len(key) // size + 1).to_bytes(4), hash_name)
        total = int.from_bytes(block)
        for _ in range(iterations - 1):
            block = hmac.digest(password, block, hash_name)
            total ^= int.from_bytes(block)
        key += total.to_bytes(size)
    return key[:dklen]


def scrypt(password, *, salt, n, r, p, maxmem=0, dklen=64):
    from _owc import host
    if n < 2 or n & (n - 1):
        raise ValueError("n must be a power of 2.")
    if r < 1 or p < 1 or r * p >= 1 << 30 or dklen < 1 or maxmem < 0:
        raise ValueError("Invalid parameter combination for n, r, p, maxmem.")
    if 128 * r * (n + p + 2) > (maxmem or 32 << 20):
        raise ValueError("memory limit exceeded")
    return bytes.fromhex(host.scrypt(_buffer(password, "password"), _buffer(salt, "salt"), dklen, n, r, p))
