'use strict';

// Outbound proxy core: the settings, the direct-or-proxy decision, and the CONNECT tunnel itself
// (services/outboundProxy.js), against the in-process proxy simulator.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const tls = require('tls');
const util = require('util');

const outboundProxy = require('../services/outboundProxy');
const egressGuard = require('../services/egressGuard');
const { parseProxyEnv, createRouter, openTunnel, connect, TunnelStream, describe } = outboundProxy;
const { startConnectProxy } = require('./support/connectProxySimulator');
const { KEY, CERT } = require('./support/tlsFixture');
const { certFor, routerFor, until, assertNoSecret, PASSWORD, PASSWORD_B64 } = require('./support/proxyTestKit');

const cleanups = [];
test.after(async () => {
  for (const c of cleanups.reverse()) await c();
});

/** A TCP server that answers each chunk with "echo:<chunk>". */
async function echoServer(tlsOptions) {
  const sockets = new Set();
  const onSocket = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
    s.on('data', (d) => s.write(`echo:${d}`));
  };
  const server = tlsOptions ? tls.createServer(tlsOptions, onSocket) : net.createServer(onSocket);
  const raw = new Set(); // every accepted connection, also one whose TLS handshake never finished
  server.on('connection', (c) => raw.add(c).size && c.on('close', () => raw.delete(c)));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const close = () =>
    new Promise((r) => {
      for (const s of [...sockets, ...raw]) s.destroy();
      server.close(() => r());
    });
  cleanups.push(close);
  return { port: server.address().port, sockets, close };
}

const roundTrip = (socket, text) =>
  new Promise((resolve, reject) => {
    socket.once('data', (d) => resolve(String(d)));
    socket.once('error', reject);
    socket.write(text);
  });

// ---- settings -------------------------------------------------------------------

test('settings: unset means no proxy; a full URL is parsed and the password is kept out of every printable form', () => {
  assert.equal(parseProxyEnv({}), null);
  assert.equal(parseProxyEnv({ MANIFOLD_PROXY: '  ' }), null);
  const c = parseProxyEnv({ MANIFOLD_PROXY: `http://plant:${PASSWORD}@proxy.plant.example:3128`, MANIFOLD_NO_PROXY: 'historian.plant.example, .lan 10.20.0.0/16' });
  assert.equal(c.scheme, 'http');
  assert.equal(c.host, 'proxy.plant.example');
  assert.equal(c.port, 3128);
  assert.equal(c.hostPort, 'proxy.plant.example:3128');
  assert.equal(c.display, 'http://plant:***@proxy.plant.example:3128');
  assert.equal(c.authorization, `Basic ${PASSWORD_B64}`, 'the header value exists for the CONNECT request');
  assert.deepEqual(c.noProxy, ['historian.plant.example', '.lan', '10.20.0.0/16']);
  assertNoSecret(assert, JSON.stringify(c), 'JSON');
  assertNoSecret(assert, util.inspect(c, { depth: 5 }), 'util.inspect');
  assertNoSecret(assert, JSON.stringify({ ...c }), 'object spread');
  assertNoSecret(assert, describe(createRouter({ config: c })), 'describe()');

  assert.equal(parseProxyEnv({ MANIFOLD_PROXY: 'http://proxy.example' }).port, 80);
  assert.equal(parseProxyEnv({ MANIFOLD_PROXY: 'https://proxy.example' }).port, 443);
  assert.equal(parseProxyEnv({ MANIFOLD_PROXY: 'http://[fd00::1]:8080' }).hostPort, '[fd00::1]:8080');
  const enc = parseProxyEnv({ MANIFOLD_PROXY: 'http://dom%5Cuser:p%40ss%3Aword@proxy.example:8080' });
  assert.equal(enc.authorization, `Basic ${Buffer.from('dom\\user:p@ss:word').toString('base64')}`, 'percent-encoded credentials are decoded');
  assert.equal(parseProxyEnv({ MANIFOLD_PROXY: 'http://user@proxy.example:8080' }).display, 'http://user@proxy.example:8080');
});

test('settings: HTTPS_PROXY, HTTP_PROXY and NO_PROXY are not read', () => {
  assert.equal(parseProxyEnv({ HTTPS_PROXY: 'http://other:3128', HTTP_PROXY: 'http://other:3128', https_proxy: 'http://other:3128', ALL_PROXY: 'http://other:3128', NO_PROXY: '*' }), null);
});

test('settings: a malformed value is one clear error that never repeats the value', () => {
  const bad = (env, re) =>
    assert.throws(
      () => parseProxyEnv(env),
      (e) => {
        assert.equal(e.code, 'PROXY_CONFIG');
        assert.match(e.message, re);
        assert.ok(!e.message.includes('\n'), 'one line');
        assertNoSecret(assert, e.message, 'config error');
        return true;
      }
    );
  bad({ MANIFOLD_PROXY: `proxy.example:3128` }, /MANIFOLD_PROXY .*scheme is missing/);
  bad({ MANIFOLD_PROXY: `socks5://plant:${PASSWORD}@proxy.example:1080` }, /SOCKS proxies are not supported/);
  bad({ MANIFOLD_PROXY: `ftp://plant:${PASSWORD}@proxy.example` }, /scheme "ftp" is not supported/);
  bad({ MANIFOLD_PROXY: `http://plant:${PASSWORD}@proxy.example:99999` }, /cannot be parsed/);
  bad({ MANIFOLD_PROXY: `http://plant:${PASSWORD}@proxy.example:3128/path` }, /path, query or fragment/);
  bad({ MANIFOLD_PROXY: `http://:${PASSWORD}@proxy.example:3128` }, /password needs a user/);
  bad({ MANIFOLD_PROXY: `http://plant:${PASSWORD}@proxy example:3128` }, /spaces or control/);
  bad({ MANIFOLD_PROXY: 'http://' }, /cannot be parsed|host is missing/);
  bad({ MANIFOLD_PROXY: 'http://proxy.example:3128', MANIFOLD_NO_PROXY: 'ok.example, bad/entry' }, /MANIFOLD_NO_PROXY: "bad\/entry"/);
  bad({ MANIFOLD_NO_PROXY: '10.0.0.0/40' }, /MANIFOLD_NO_PROXY/); // checked even without a proxy
  bad({ MANIFOLD_PROXY: 'http://proxy.example:3128', MANIFOLD_PROXY_CA: '/x.pem' }, /only used with an https/);
  assert.throws(() => parseProxyEnv({ MANIFOLD_PROXY: 'https://proxy.example', MANIFOLD_PROXY_CA: '/no/such/file.pem' }), /MANIFOLD_PROXY_CA: cannot read \/no\/such\/file\.pem \(ENOENT\)/);
  assert.throws(() => parseProxyEnv({ MANIFOLD_PROXY: 'https://proxy.example', MANIFOLD_PROXY_CA: '/x' }, { readFile: () => 'not a pem' }), /holds no PEM certificate/);
});

test('no-proxy list: names with subdomains, suffixes, addresses and IPv4 blocks', () => {
  const c = parseProxyEnv({ MANIFOLD_PROXY: 'http://p:1', MANIFOLD_NO_PROXY: 'Example.com,.corp.example,*.lab.example 192.0.2.7,10.1.0.0/16,[2001:db8::5]' });
  const direct = (h) => c.noProxyMatch(h);
  assert.ok(direct('example.com') && direct('a.b.example.com'));
  assert.ok(!direct('notexample.com'));
  assert.ok(direct('x.corp.example') && !direct('corp.example'), '.suffix matches subdomains only');
  assert.ok(direct('y.lab.example') && !direct('lab.example'));
  assert.ok(direct('192.0.2.7') && !direct('192.0.2.8'));
  assert.ok(direct('10.1.200.3') && !direct('10.2.0.1'));
  assert.ok(direct('2001:db8::5'));
});

// ---- routing --------------------------------------------------------------------

test('routing: public goes through the proxy; loopback, private, link-local, localhost and the no-proxy list do not', async () => {
  const proxy = { url: 'http://127.0.0.1:9' };
  const off = createRouter({ config: null });
  assert.deepEqual(await off.route('broker.example.com'), { via: 'direct', reason: 'no proxy configured' });
  assert.equal(describe(off).enabled, false);

  // Production classifier (no seam): only real public addresses are tunnelled.
  const r = createRouter({
    config: parseProxyEnv({ MANIFOLD_PROXY: proxy.url, MANIFOLD_NO_PROXY: 'historian.plant.example,203.0.114.0/24' }),
    lookup: async (h) => {
      const table = { 'cloud.example.com': ['8.8.8.8'], 'plc.plant.example': ['10.1.2.3'], 'mixed.example': ['8.8.8.8', '192.168.1.5'], 'listed-ip.example': ['203.0.114.9'], 'rebind.example': ['169.254.169.254'] };
      if (!table[h]) throw new Error('ENOTFOUND');
      return table[h].map((address) => ({ address, family: 4 }));
    }
  });
  const via = async (h) => (await r.route(h)).via;
  assert.equal(await via('8.8.8.8'), 'proxy');
  assert.equal(await via('2606:4700::1111'), 'proxy');
  assert.equal(await via('cloud.example.com'), 'proxy');
  assert.equal(await via('unknown.cloud.example'), 'proxy', 'a name that does not resolve here is the proxy\'s to resolve');
  for (const h of ['127.0.0.1', '::1', '10.0.0.5', '172.16.9.9', '192.168.1.1', 'fd12::1', 'localhost', 'app.localhost', 'plc.plant.example', 'mixed.example']) {
    assert.equal(await via(h), 'direct', h);
  }
  assert.equal(await via('historian.plant.example'), 'direct');
  assert.equal(await via('db.historian.plant.example'), 'direct');
  assert.equal(await via('203.0.114.9'), 'direct', 'no-proxy block, literal');
  assert.equal(await via('listed-ip.example'), 'direct', 'no-proxy block, resolved address');

  // Never handed to the proxy: metadata names, link-local literals, names resolving there.
  for (const h of ['169.254.169.254', 'fe80::1', '100.100.100.200', 'metadata.google.internal', 'metadata', 'rebind.example']) {
    await assert.rejects(r.route(h), (e) => e.code === 'EGRESS_BLOCKED', h);
  }
  // The caller's policy is applied to literals and to every resolved address before the decision.
  const refusePrivate = (a) => {
    if (!egressGuard.isAllowedAddress(a)) throw new egressGuard.EgressBlockedError(a, 'private/internal address');
  };
  await assert.rejects(r.route('10.0.0.5', { check: refusePrivate }), /blocked/);
  await assert.rejects(r.route('mixed.example', { check: refusePrivate }), /blocked/);
  assert.equal((await r.route('cloud.example.com', { check: refusePrivate })).via, 'proxy');
});

test('status description: host:port, what is proxied, what is direct, no password', () => {
  const d = describe(createRouter({ config: parseProxyEnv({ MANIFOLD_PROXY: `http://plant:${PASSWORD}@proxy.plant.example:3128`, MANIFOLD_NO_PROXY: 'a.example' }) }));
  assert.equal(d.enabled, true);
  assert.equal(d.proxy, 'proxy.plant.example:3128');
  assert.equal(d.url, 'http://plant:***@proxy.plant.example:3128');
  assert.equal(d.authentication, 'basic');
  assert.deepEqual(d.noProxy, ['a.example']);
  assert.ok(d.proxied.some((k) => /MQTT/.test(k)) && d.proxied.some((k) => /Historians/.test(k)) && d.proxied.some((k) => /webhooks/.test(k)) && d.proxied.some((k) => /URL devices/.test(k)));
  assert.ok(d.direct.some((k) => k.kind === 'OPC UA') && d.direct.some((k) => /Modbus/.test(k.kind)) && d.direct.some((k) => /SNMP/.test(k.kind)));
  assertNoSecret(assert, d, 'describe');
});

// ---- the tunnel -----------------------------------------------------------------

test('tunnel: CONNECT carries the host NAME and Basic credentials; bytes flow both ways', async () => {
  const echo = await echoServer();
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  const config = parseProxyEnv({ MANIFOLD_PROXY: proxy.url });
  const socket = await openTunnel(config, { host: 'broker.cloud.test', port: echo.port });
  assert.equal(await roundTrip(socket, 'hello'), 'echo:hello');
  assert.deepEqual(proxy.connects.map((c) => [c.target, c.authorization, c.status]), [[`broker.cloud.test:${echo.port}`, `Basic ${PASSWORD_B64}`, 200]]);
  socket.destroy();
  await until(() => proxy.openSockets() === 0, 2000, 'proxy socket closed');
});

test('tunnel: an IPv6 target is bracketed', async () => {
  const proxy = await startConnectProxy({ mode: 403 });
  cleanups.push(proxy.close);
  await assert.rejects(openTunnel(parseProxyEnv({ MANIFOLD_PROXY: proxy.url }), { host: '2606:4700::1111', port: 8883 }), /\[2606:4700::1111\]:8883/);
  assert.equal(proxy.connects[0].target, '[2606:4700::1111]:8883');
});

test('tunnel failures name the proxy and the target, say what happened, and leave no socket behind', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  const good = parseProxyEnv({ MANIFOLD_PROXY: proxy.url });
  const wrong = parseProxyEnv({ MANIFOLD_PROXY: `http://plant:not-${PASSWORD}@127.0.0.1:${proxy.port}` });
  const anonymous = parseProxyEnv({ MANIFOLD_PROXY: `http://127.0.0.1:${proxy.port}` });
  const P = `127\\.0\\.0\\.1:${proxy.port}`;
  const fails = async (config, opts, code, re) => {
    await assert.rejects(openTunnel(config, { host: 'broker.cloud.test', port: 8883, ...opts }), (e) => {
      assert.equal(e.name, 'ProxyError');
      assert.equal(e.code, code);
      assert.equal(e.hop, 'proxy');
      assert.match(e.message, re);
      assertNoSecret(assert, e.message, code);
      assertNoSecret(assert, util.inspect(e, { depth: 4 }), `${code} inspected`);
      return true;
    });
  };
  await fails(wrong, {}, 'PROXY_REFUSED', new RegExp(`^proxy ${P} refused the tunnel to broker\\.cloud\\.test:8883: 407 Proxy Authentication Required \\(check the user and password in MANIFOLD_PROXY\\)$`));
  await fails(anonymous, {}, 'PROXY_REFUSED', /407 Proxy Authentication Required/);
  proxy.mode = 403;
  await fails(good, {}, 'PROXY_REFUSED', new RegExp(`^proxy ${P} refused the tunnel to broker\\.cloud\\.test:8883: 403 Forbidden \\(the proxy does not allow this destination or port\\)$`));
  proxy.mode = 502;
  await fails(good, {}, 'PROXY_REFUSED', /refused the tunnel to broker\.cloud\.test:8883: 502 Bad Gateway$/);
  proxy.mode = 'close';
  await fails(good, {}, 'PROXY_CLOSED', new RegExp(`^proxy ${P} closed the connection before the tunnel to broker\\.cloud\\.test:8883 was open$`));
  proxy.mode = 'hang';
  await fails(good, { timeoutMs: 150 }, 'PROXY_TIMEOUT', new RegExp(`^proxy ${P} did not open the tunnel to broker\\.cloud\\.test:8883 within 150 ms$`));
  // Cancelled while the proxy hangs.
  const ac = new AbortController();
  const pending = openTunnel(good, { host: 'broker.cloud.test', port: 8883, signal: ac.signal });
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(pending, (e) => e.code === 'PROXY_ABORTED');
  await until(() => proxy.openSockets() === 0, 2000, 'every failed tunnel closed its proxy socket');

  // Nothing listens on the proxy port.
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  await fails(parseProxyEnv({ MANIFOLD_PROXY: `http://plant:${PASSWORD}@127.0.0.1:${deadPort}` }), {}, 'PROXY_UNREACHABLE', new RegExp(`^proxy 127\\.0\\.0\\.1:${deadPort} is unreachable \\(ECONNREFUSED\\); no tunnel to broker\\.cloud\\.test:8883$`));

  // Something that is not an HTTP proxy.
  const banner = net.createServer((s) => s.on('error', () => {}).resume().end('SSH-2.0-OpenSSH_9.6\r\n\r\n'));
  await new Promise((r) => banner.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => banner.close(r)));
  await fails(parseProxyEnv({ MANIFOLD_PROXY: `http://127.0.0.1:${banner.address().port}` }), {}, 'PROXY_PROTOCOL', /did not answer the tunnel request .* with HTTP/);
});

test('tunnel: bytes the target sends right behind the proxy answer are not lost', async () => {
  // A proxy that writes "200" and the first target bytes in one packet.
  const server = net.createServer((s) => {
    s.once('data', () => s.write('HTTP/1.1 200 Connection established\r\n\r\nEARLY-BYTES'));
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const socket = await openTunnel(parseProxyEnv({ MANIFOLD_PROXY: `http://127.0.0.1:${server.address().port}` }), { host: 'x.cloud.test', port: 1 });
  const first = await new Promise((r) => socket.once('data', (d) => r(String(d))));
  assert.equal(first, 'EARLY-BYTES');
  socket.destroy();
  await new Promise((r) => server.close(r));
});

test('https:// proxy: TLS to the proxy (verified with MANIFOLD_PROXY_CA), then the tunnel', async () => {
  const echo = await echoServer();
  const proxy = await startConnectProxy({ tls: { key: KEY, cert: CERT }, auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  assert.match(proxy.url, /^https:\/\/plant:.*@localhost:\d+$/);
  const config = parseProxyEnv({ MANIFOLD_PROXY: proxy.url, MANIFOLD_PROXY_CA: '/ca.pem' }, { readFile: () => CERT });
  const socket = await openTunnel(config, { host: 'broker.cloud.test', port: echo.port });
  assert.ok(socket.encrypted, 'the hop to the proxy is TLS');
  assert.equal(await roundTrip(socket, 'x'), 'echo:x');
  socket.destroy();
  assert.equal(proxy.connects[0].target, `broker.cloud.test:${echo.port}`);
  // Without the CA the proxy's own certificate is refused, and the error says which hop.
  await assert.rejects(openTunnel(parseProxyEnv({ MANIFOLD_PROXY: proxy.url }), { host: 'broker.cloud.test', port: echo.port }), (e) => {
    assert.equal(e.code, 'PROXY_TLS');
    assert.match(e.message, /^proxy localhost:\d+: the TLS connection to the proxy itself failed \(.+\); for a proxy with a private CA set MANIFOLD_PROXY_CA$/);
    assertNoSecret(assert, e.message, 'PROXY_TLS');
    return true;
  });
});

// ---- connect(): tunnel or direct, TLS to the target end to end ---------------------

test('connect: TLS to the target runs inside the tunnel with the target name; the proxy sees only host:port', async () => {
  const pair = certFor('secure.cloud.test');
  const echo = await echoServer(pair);
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const router = routerFor(proxy);
  const r = await connect({ router, host: 'secure.cloud.test', port: echo.port, tls: { ca: pair.cert } });
  assert.equal(r.via, 'proxy');
  assert.equal(r.proxy, proxy.hostPort);
  assert.equal(r.socket.authorized, true);
  assert.equal(r.socket.servername, 'secure.cloud.test');
  assert.equal(r.socket.getPeerCertificate().subject.CN, 'secure.cloud.test');
  assert.equal(await roundTrip(r.socket, 'tls'), 'echo:tls');
  r.socket.destroy();
  assert.deepEqual(proxy.connects.map((c) => c.target), [`secure.cloud.test:${echo.port}`]);

  // A certificate for another name, or an untrusted one, is the TARGET's failure (not a proxy error).
  const other = certFor('other.cloud.test');
  await assert.rejects(connect({ router, host: 'secure.cloud.test', port: echo.port, tls: { ca: other.cert } }), (e) => e.name !== 'ProxyError' && /self.signed|unable to verify|certificate/i.test(`${e.code} ${e.message}`));
  await assert.rejects(connect({ router, host: 'wrongname.cloud.test', port: echo.port, tls: { ca: pair.cert } }), (e) => e.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
  await until(() => proxy.openSockets() === 0, 2000, 'failed handshakes closed their tunnels');
});

test('connect: loopback, a private address and a no-proxy entry never touch the proxy; a literal the classifier calls public does', async () => {
  const echo = await echoServer();
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  // Production classifier: 127.0.0.1 is loopback, so it is direct although a proxy is configured.
  const real = routerFor(proxy);
  const direct = await connect({ router: real, host: '127.0.0.1', port: echo.port });
  assert.equal(direct.via, 'direct');
  assert.equal(await roundTrip(direct.socket, 'd'), 'echo:d');
  direct.socket.destroy();
  const viaLocalhost = await connect({ router: real, host: 'localhost', port: echo.port });
  assert.equal(viaLocalhost.via, 'direct');
  viaLocalhost.socket.destroy();
  assert.equal((await real.route('10.9.8.7')).via, 'direct');
  assert.equal(proxy.connects.length, 0, 'the proxy was never contacted');

  // The seam: this test target stands in for a public address.
  const seam = routerFor(proxy, { publicAddresses: ['127.0.0.1'] });
  const tunnelled = await connect({ router: seam, host: '127.0.0.1', port: echo.port });
  assert.equal(tunnelled.via, 'proxy');
  assert.equal(await roundTrip(tunnelled.socket, 'p'), 'echo:p');
  tunnelled.socket.destroy();
  assert.deepEqual(proxy.connects.map((c) => c.target), [`127.0.0.1:${echo.port}`]);

  // ... unless it is on the no-proxy list.
  const listed = routerFor(proxy, { publicAddresses: ['127.0.0.1'], noProxy: '127.0.0.0/8' });
  const again = await connect({ router: listed, host: '127.0.0.1', port: echo.port });
  assert.equal(again.via, 'direct');
  again.socket.destroy();
  assert.equal(proxy.connects.length, 1);
});

test('connect: link-local and metadata targets are refused without contacting the proxy', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const router = routerFor(proxy, { resolves: { 'rebind.cloud.test': ['169.254.169.254'], 'v6.cloud.test': ['fe80::1'] }, publicAddresses: ['169.254.169.254'] });
  for (const host of ['169.254.169.254', 'metadata.google.internal', 'rebind.cloud.test', 'v6.cloud.test', '192.0.0.192']) {
    await assert.rejects(connect({ router, host, port: 80 }), (e) => e.code === 'EGRESS_BLOCKED', host);
  }
  assert.equal(proxy.connects.length, 0);
});

// ---- TunnelStream ---------------------------------------------------------------

test('TunnelStream: writes wait for the tunnel; a failed open is an ordinary stream error; destroy leaves nothing open', async () => {
  const echo = await echoServer();
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const router = routerFor(proxy);
  const open = (signal) => connect({ router, host: 'stream.cloud.test', port: echo.port, signal });

  const s = new TunnelStream({ open, target: 'stream.cloud.test' });
  s.write('early'); // before the tunnel exists
  const got = await new Promise((r) => s.once('data', (d) => r(String(d))));
  assert.equal(got, 'echo:early');
  assert.equal(s.via, 'proxy');
  s.destroy();
  await until(() => proxy.openSockets() === 0 && echo.sockets.size === 0, 2000, 'destroy closed the tunnel');

  // Destroyed while the proxy is still thinking: the pending tunnel is cancelled.
  proxy.mode = 'hang';
  const pending = new TunnelStream({ open, target: 'stream.cloud.test' });
  pending.on('error', () => {});
  await until(() => proxy.openSockets() === 1, 2000, 'CONNECT sent');
  pending.destroy();
  await until(() => proxy.openSockets() === 0, 2000, 'pending tunnel cancelled');

  proxy.mode = 403;
  const failing = new TunnelStream({ open, target: 'stream.cloud.test' });
  const err = await new Promise((r) => failing.once('error', r));
  assert.match(err.message, /refused the tunnel to stream\.cloud\.test:\d+: 403/);
  await new Promise((r) => (failing.destroyed && failing.closed ? r() : failing.once('close', r)));

  // The proxy answers 200 and drops the tunnel before the target said anything.
  proxy.mode = 'close-after';
  const dropped = new TunnelStream({ open, target: 'stream.cloud.test:1' });
  const dropErr = await new Promise((r) => dropped.once('error', r));
  assert.equal(dropErr.code, 'PROXY_TUNNEL_CLOSED');
  assert.match(dropErr.message, new RegExp(`^the connection to stream\\.cloud\\.test:1 through proxy 127\\.0\\.0\\.1:${proxy.port} was closed before the target answered$`));
  await until(() => proxy.openSockets() === 0, 2000, 'no socket left');
});
