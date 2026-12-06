'use strict';

/**
 * Helpers for the outbound-proxy tests.
 *
 * The tests run on loopback, which production never sends through a proxy. Two things make a local
 * server stand in for a cloud target without touching the production rules:
 *  - names under `.cloud.test` do not resolve (the router's injected lookup says so, as DNS behind
 *    a proxy would), so they are handed to the proxy by name; the proxy simulator sends every name
 *    to 127.0.0.1;
 *  - routerFor({ publicAddresses }) injects a classifier that calls chosen literal addresses public.
 * Both are constructor arguments of createRouter; nothing in the environment can switch them on.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const { execFileSync } = require('child_process');
const egressGuard = require('../../services/egressGuard');
const outboundProxy = require('../../services/outboundProxy');

const PASSWORD = 'S3cr3t-Pr0xy-Pa55';
const PASSWORD_B64 = Buffer.from(`plant:${PASSWORD}`).toString('base64');

/** A throwaway self-signed certificate for one DNS name: { key, cert } (PEM strings). */
function certFor(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-test-cert-'));
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '5', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`, '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c')],
      { stdio: 'ignore' }
    );
    return { key: fs.readFileSync(path.join(dir, 'k'), 'utf8'), cert: fs.readFileSync(path.join(dir, 'c'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A router for a proxy simulator.
 * @param {object} proxy from startConnectProxy (or { url })
 * @param {{ noProxy?: string, resolves?: Record<string,string[]>, publicAddresses?: string[], env?: object }} [o]
 *   resolves: names the injected lookup answers (everything else is ENOTFOUND);
 *   publicAddresses: literal addresses the injected classifier calls public.
 */
function routerFor(proxy, { noProxy = '', resolves = {}, publicAddresses = [], env = {} } = {}) {
  const config = outboundProxy.parseProxyEnv({ MANIFOLD_PROXY: proxy.url, MANIFOLD_NO_PROXY: noProxy, ...env });
  const lookups = [];
  const lookup = async (host) => {
    lookups.push(host);
    const list = resolves[host];
    if (!list) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return list.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
  };
  const classify = (ip) => (publicAddresses.includes(ip) ? 'public' : egressGuard.classifyAddress(ip));
  return Object.assign(outboundProxy.createRouter({ config, lookup, classify }), { lookups });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Capture console.log/warn/error while `fn` runs; returns everything printed as one string. */
async function captureConsole(fn) {
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  let out = '';
  const grab = (...a) => {
    out += `${a.map((x) => (typeof x === 'string' ? x : require('util').inspect(x, { depth: 6 }))).join(' ')}\n`;
  };
  Object.assign(console, { log: grab, warn: grab, error: grab, info: grab });
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return out;
}

/** Assert that neither the proxy password nor its Basic encoding appears in `value` (any shape). */
function assertNoSecret(assert, value, where) {
  const text = typeof value === 'string' ? value : require('util').inspect(value, { depth: 12, showHidden: false }) + JSON.stringify(value ?? null);
  assert.ok(!text.includes(PASSWORD), `${where}: the proxy password leaked`);
  assert.ok(!text.includes(PASSWORD_B64), `${where}: the encoded proxy credentials leaked`);
}

/**
 * A minimal PostgreSQL server: accepts any startup, answers every statement with success. Enough
 * for the pg driver to connect, create a table and insert rows. `tls: { key, cert }` makes it
 * accept an SSLRequest. Records the statements it was sent.
 */
function startFakePostgres({ tls: tlsOptions = null } = {}) {
  const statements = [];
  const sockets = new Set();
  const msg = (type, body = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5);
    head.write(type, 0, 'latin1');
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const ready = () => msg('Z', Buffer.from('I'));
  const complete = (tag) => msg('C', Buffer.from(`${tag}\0`));
  const session = (stream) => {
    let buf = Buffer.alloc(0);
    let started = false;
    stream.on('error', () => {});
    stream.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const code = buf.readInt32BE(4);
          buf = buf.subarray(len);
          if (code === 80877103) {
            // SSLRequest
            if (!tlsOptions) {
              stream.write('N');
              continue;
            }
            stream.write('S');
            stream.removeAllListeners('data');
            const secure = new tls.TLSSocket(stream, { isServer: true, key: tlsOptions.key, cert: tlsOptions.cert });
            session(secure);
            return;
          }
          started = true;
          const auth = Buffer.alloc(4);
          stream.write(Buffer.concat([msg('R', auth), msg('S', Buffer.from('server_version\x0016.0\0')), ready()]));
          continue;
        }
        if (buf.length < 5) return;
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < len + 1) return;
        const body = buf.subarray(5, len + 1);
        buf = buf.subarray(len + 1);
        if (type === 'Q') {
          statements.push(body.toString('utf8').replace(/\0$/, ''));
          stream.write(Buffer.concat([complete('OK'), ready()]));
        } else if (type === 'P') {
          const nameEnd = body.indexOf(0);
          const sqlEnd = body.indexOf(0, nameEnd + 1);
          statements.push(body.subarray(nameEnd + 1, sqlEnd).toString('utf8'));
          stream.write(msg('1'));
        } else if (type === 'B') stream.write(msg('2'));
        else if (type === 'D') stream.write(msg('n'));
        else if (type === 'E') stream.write(complete('INSERT 0 1'));
        else if (type === 'S') stream.write(ready());
        else if (type === 'X') stream.end();
      }
    });
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    session(socket);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        statements,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          })
      })
    );
  });
}

module.exports = { certFor, routerFor, sleep, until, captureConsole, assertNoSecret, startFakePostgres, PASSWORD, PASSWORD_B64 };
