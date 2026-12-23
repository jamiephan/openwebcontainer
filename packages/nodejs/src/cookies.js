// Cookies of the previews. A Service Worker's Response cannot set cookies, and a preview shares
// its origin with the host page, whose cookies are none of the container's business. So the
// kernel worker keeps the cookies that servers in the container set, and adds them to later
// preview requests. As in browsers they belong to the host (localhost), not to a port.
// Scripts in the page do not see them in document.cookie.

export class CookieJar {
  constructor(now = Date.now) {
    this._now = now;
    this._cookies = new Map(); // "path;name" → { name, value, path, expires }
  }

  /** Store a `Set-Cookie` header of the response to a request for `requestPath`. */
  store(header, requestPath) {
    const [pair, ...attributes] = header.split(';');
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    if (eq < 1 || !name) return;
    // Default path: the directory of the request (RFC 6265 5.1.4).
    let path = requestPath.split('?')[0].replace(/\/[^/]*$/, '') || '/';
    let expires = Infinity;
    let maxAge = null;
    for (const a of attributes) {
      const [key, ...rest] = a.split('=');
      const value = rest.join('=').trim();
      const k = key.trim().toLowerCase();
      if (k === 'path' && value.startsWith('/')) path = value;
      else if (k === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
      else if (k === 'expires' && !Number.isNaN(Date.parse(value))) expires = Date.parse(value);
    }
    if (maxAge !== null) expires = maxAge > 0 ? this._now() + maxAge * 1000 : 0;
    const id = `${path};${name}`;
    if (expires <= this._now()) this._cookies.delete(id);
    else this._cookies.set(id, { name, value: pair.slice(eq + 1).trim(), path, expires });
  }

  /** The `Cookie` header for a request, or '' for none. Longer paths come first. */
  header(requestPath) {
    const p = requestPath.split('?')[0];
    const matches = (path) => p === path || p.startsWith(path.endsWith('/') ? path : `${path}/`);
    for (const [id, c] of this._cookies) if (c.expires <= this._now()) this._cookies.delete(id);
    return [...this._cookies.values()]
      .filter((c) => matches(c.path))
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
}
