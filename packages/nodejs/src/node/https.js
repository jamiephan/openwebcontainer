// node:https — same machinery as http. Servers are plain-text inside the container (the
// preview is served by the Service Worker over the page's own HTTPS origin); external
// requests are real HTTPS via fetch through the proxy.
import http, { ClientRequest, Server as HttpServer } from './http.js';

export class Agent extends http.Agent {
  constructor(opts) {
    super(opts);
    this.defaultPort = 443;
    this.protocol = 'https:';
  }
}
export const globalAgent = new Agent();

export class Server extends HttpServer {
  constructor(opts, listener) {
    if (typeof opts === 'function') {
      listener = opts;
      opts = {};
    }
    super(opts, listener);
  }
  setSecureContext() {}
  addContext() {}
}

export function createServer(opts, listener) {
  return new Server(opts, listener);
}

export function request(input, options, cb) {
  return new ClientRequest(input, options, cb, { protocol: 'https:', defaultPort: 443 });
}

export function get(input, options, cb) {
  const req = request(input, options, cb);
  req.end();
  return req;
}

const https = { Agent, globalAgent, Server, createServer, request, get };
export default https;
