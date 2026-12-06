'use strict';

/**
 * An in-process HTTP CONNECT proxy for tests.
 *
 *   const proxy = await startConnectProxy({ auth: { user: 'u', password: 'p' } });
 *   proxy.url            'http://127.0.0.1:<port>' (with user:password@ when auth is set)
 *   proxy.connects       every CONNECT seen: { target, host, port, authorization, status }
 *   proxy.mode           'ok' | 403 | 407 | 502 (any status) | 'hang' (never answers)
 *                        | 'close' (drops the connection instead of answering)
 *                        | 'close-after' (answers 200, then drops the tunnel at once)
 *   proxy.resolve        (host, port) => { host, port }: where a tunnel really goes. The default
 *                        sends every name to 127.0.0.1, which is how a name that does not exist
 *                        locally still reaches a local test server, as it would behind a real proxy.
 *   proxy.openSockets()  client connections still open (leak checks)
 *   await proxy.close()
 *
 * `tls: { key, cert }` makes it an https:// proxy.
 */

const net = require('net');
const tls = require('tls');

function startConnectProxy({ auth = null, mode = 'ok', tls: tlsOptions = null, resolve = null } = {}) {
  const clients = new Set();
  const upstreams = new Set();
  const state = {
    mode,
    auth,
    connects: [],
    resolve: resolve || ((host, port) => ({ host: '127.0.0.1', port })),
    openSockets: () => [...clients].filter((s) => !s.destroyed).length,
    dropTunnels() {
      for (const s of [...clients, ...upstreams]) s.destroy();
    }
  };
  const onClient = (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.removeListener('data', onData);
      client.pause();
      const lines = head.subarray(0, end).toString('latin1').split('\r\n');
      const rest = head.subarray(end + 4);
      const m = /^CONNECT (\S+) HTTP\/1\.1$/.exec(lines[0]);
      const headers = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(':');
        if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      const answer = (status, text, extra = '') => client.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\n\r\n`);
      if (!m) {
        state.connects.push({ target: null, raw: lines[0], status: 400 });
        return answer(400, 'Bad Request');
      }
      const target = m[1];
      const cut = target.lastIndexOf(':');
      const host = target.slice(0, cut).replace(/^\[|\]$/g, '');
      const port = Number(target.slice(cut + 1));
      const record = { target, host, port, authorization: headers['proxy-authorization'] || null, status: null };
      state.connects.push(record);
      if (state.auth) {
        const want = `Basic ${Buffer.from(`${state.auth.user}:${state.auth.password}`).toString('base64')}`;
        if (record.authorization !== want) {
          record.status = 407;
          return answer(407, 'Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="proxy"\r\n');
        }
      }
      if (state.mode === 'hang') return undefined;
      if (state.mode === 'close') {
        record.status = 0;
        return client.destroy();
      }
      if (typeof state.mode === 'number') {
        record.status = state.mode;
        return answer(state.mode, { 403: 'Forbidden', 407: 'Proxy Authentication Required', 502: 'Bad Gateway' }[state.mode] || 'Refused');
      }
      const to = state.resolve(host, port);
      const upstream = net.connect({ host: to.host, port: to.port });
      upstreams.add(upstream);
      upstream.on('close', () => {
        upstreams.delete(upstream);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
      upstream.on('error', () => {
        if (record.status === null) {
          record.status = 502;
          answer(502, 'Bad Gateway');
        } else client.destroy();
      });
      upstream.on('connect', () => {
        record.status = 200;
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (state.mode === 'close-after') {
          client.destroy();
          return;
        }
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
      });
      return undefined;
    };
    client.on('data', onData);
  };
  const server = tlsOptions ? tls.createServer(tlsOptions, onClient) : net.createServer(onClient);
  return new Promise((resolveStart, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const scheme = tlsOptions ? 'https' : 'http';
      const hostName = tlsOptions ? 'localhost' : '127.0.0.1';
      const cred = state.auth ? `${encodeURIComponent(state.auth.user)}:${encodeURIComponent(state.auth.password)}@` : '';
      resolveStart(
        Object.assign(state, {
          port,
          hostPort: `${hostName}:${port}`,
          url: `${scheme}://${cred}${hostName}:${port}`,
          close: () =>
            new Promise((done) => {
              state.dropTunnels();
              server.close(() => done());
            })
        })
      );
    });
  });
}

module.exports = { startConnectProxy };
