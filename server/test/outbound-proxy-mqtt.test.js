'use strict';

// MQTT brokers through the outbound proxy: all four transports, TLS verified end to end against the
// broker's NAME, direct targets untouched, proxy failures reported by hop, reconnect as usual.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const Aedes = require('aedes');
const WebSocket = require('ws');

const MqttManager = require('../services/mqttManager');
const outboundProxy = require('../services/outboundProxy');
const { startConnectProxy } = require('./support/connectProxySimulator');
const { certFor, routerFor, until, assertNoSecret, PASSWORD } = require('./support/proxyTestKit');

const BROKER = 'broker.cloud.test'; // does not resolve: only the proxy can reach it
const PROTOCOLS = ['mqtt', 'mqtts', 'ws', 'wss'];

let pair;
let aedes;
let servers;
const rawSockets = new Set();

test.before(async () => {
  pair = certFor(BROKER);
  const AedesClass = Aedes.Aedes || Aedes;
  aedes = AedesClass.createBroker ? await AedesClass.createBroker() : new AedesClass();
  const overWs = (server) => new WebSocket.WebSocketServer({ server }).on('connection', (sock) => aedes.handle(WebSocket.createWebSocketStream(sock)));
  servers = { mqtt: net.createServer(aedes.handle), mqtts: tls.createServer(pair, aedes.handle), ws: http.createServer(), wss: https.createServer(pair) };
  overWs(servers.ws);
  overWs(servers.wss);
  for (const s of Object.values(servers)) {
    s.on('connection', (c) => {
      rawSockets.add(c);
      c.on('close', () => rawSockets.delete(c));
    });
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
  }
});

test.after(async () => {
  outboundProxy._setRouterForTests(null);
  await new Promise((r) => aedes.close(r));
  for (const c of rawSockets) c.destroy();
  for (const s of Object.values(servers)) s.close();
});

function manager() {
  const events = [];
  const m = new MqttManager({ emit: (name, payload) => events.push({ name, payload }) });
  return { m, events };
}
const port = (protocol) => servers[protocol].address().port;
let clientSeq = 0;
// One client id per connection: they all talk to the same test broker, which drops a duplicate id.
const config = (protocol, extra = {}) => ({ id: protocol, host: BROKER, port: port(protocol), protocol, ca: pair.cert, subscribeFilter: 'a/#', timeout: 4000, clientId: `proxy-test-${process.pid}-${++clientSeq}`, ...extra });
function disconnectAll(m) {
  for (const c of m.getConnections()) {
    try {
      m.disconnectFromBroker(c.id);
    } catch {
      /* never connected */
    }
  }
}

test('mqtt, mqtts, ws and wss reach a broker that only the proxy can resolve; TLS is verified against the broker name', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  outboundProxy._setRouterForTests(routerFor(proxy));
  const { m, events } = manager();
  try {
    for (const p of PROTOCOLS) m.connectToBroker(config(p));
    await until(() => PROTOCOLS.every((p) => m.getConnection(p).status === 'connected'), 10000, 'all four transports connected').catch((e) => {
      throw new Error(`${e.message}: ${PROTOCOLS.map((p) => `${p}=${m.getConnection(p).status} ${m.getConnection(p).lastError || ''}`).join('; ')}`);
    });
    // The proxy was asked for the NAME, once per transport, with the credentials.
    assert.deepEqual(proxy.connects.map((c) => c.target).sort(), PROTOCOLS.map((p) => `${BROKER}:${port(p)}`).sort());
    assert.ok(proxy.connects.every((c) => c.status === 200 && /^Basic /.test(c.authorization)));
    for (const p of PROTOCOLS) {
      assert.deepEqual(m.getConnection(p).route, { via: 'proxy', proxy: proxy.hostPort }, p);
      assert.equal(m.getPosture(p).facts.route, `via proxy ${proxy.hostPort}`, p);
    }
    // End to end: the certificate the manager saw is the broker's, not something the proxy presented.
    assert.equal(m.getConnection('mqtts').tls.certificate.subject, BROKER);
    assert.match(m.getPosture('mqtt').findings.find((f) => f.id === 'plaintext-transport').detail, new RegExp(`outbound proxy ${proxy.hostPort.replace(/\./g, '\\.')}`));

    // Data really flows through the tunnel.
    const got = new Promise((resolve) => m.on('message', (msg) => msg.topic === 'a/b' && resolve(msg)));
    await m.publish('ws', 'a/b', 'through-the-proxy', { qos: 1 });
    const message = await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('no message through the tunnel')), 4000))]);
    assert.equal(message.topic, 'a/b');

    assertNoSecret(assert, m.getConnections(), 'connection list');
    assertNoSecret(assert, events, 'socket events');
    assertNoSecret(assert, PROTOCOLS.map((p) => m.getPosture(p)), 'posture');
  } finally {
    disconnectAll(m);
    await until(() => proxy.openSockets() === 0, 4000, 'tunnels closed on disconnect');
    await proxy.close();
  }
});

test('a certificate that is not valid for the broker name is refused inside the tunnel (verification is end to end)', async () => {
  const proxy = await startConnectProxy();
  outboundProxy._setRouterForTests(routerFor(proxy));
  const { m } = manager();
  const other = certFor('other.cloud.test');
  try {
    for (const p of ['mqtts', 'wss']) m.connectToBroker(config(p, { ca: other.cert, reconnect: false }));
    await until(() => ['mqtts', 'wss'].every((p) => m.getConnection(p).lastError), 6000, 'TLS refused');
    for (const p of ['mqtts', 'wss']) {
      assert.notEqual(m.getConnection(p).status, 'connected');
      assert.match(m.getConnection(p).lastError, /self.signed|certificate|verify/i, 'the target, not the proxy, is named as the problem');
      assert.doesNotMatch(m.getConnection(p).lastError, /^proxy /);
    }
    assert.equal(proxy.connects.length, 2, 'the tunnel itself was opened');
  } finally {
    disconnectAll(m);
    await until(() => proxy.openSockets() === 0, 4000, 'tunnels closed');
    await proxy.close();
  }
});

test('loopback and no-proxy brokers connect directly and never touch the proxy', async () => {
  const proxy = await startConnectProxy();
  // Production classifier for 127.0.0.1 (loopback => direct).
  outboundProxy._setRouterForTests(routerFor(proxy));
  const { m } = manager();
  try {
    m.connectToBroker(config('mqtt', { id: 'ip', host: '127.0.0.1' }));
    m.connectToBroker(config('ws', { id: 'ws-ip', host: '127.0.0.1' }));
    m.connectToBroker(config('mqtts', { id: 'tls-ip', host: '127.0.0.1', rejectUnauthorized: false }));
    m.connectToBroker(config('mqtt', { id: 'name', host: 'localhost' }));
    await until(() => ['ip', 'ws-ip', 'tls-ip', 'name'].every((id) => m.getConnection(id).status === 'connected'), 8000, 'direct connections');
    assert.equal(proxy.connects.length, 0, 'the proxy was not contacted');
    assert.deepEqual(m.getConnection('ip').route, { via: 'direct', proxy: null });
    assert.equal(m.getConnection('name').route, null, 'localhost never reaches the router: the connection is built exactly as without a proxy');
    assert.equal(m.getPosture('ip').facts.route, undefined);
  } finally {
    disconnectAll(m);
  }

  // The seam: 127.0.0.1 stands in for a public address => tunnelled; with a no-proxy entry => direct again.
  outboundProxy._setRouterForTests(routerFor(proxy, { publicAddresses: ['127.0.0.1'] }));
  const second = manager().m;
  try {
    second.connectToBroker(config('mqtt', { id: 'public-ip', host: '127.0.0.1' }));
    await until(() => second.getConnection('public-ip').status === 'connected', 6000, 'tunnelled literal');
    assert.deepEqual(proxy.connects.map((c) => c.target), [`127.0.0.1:${port('mqtt')}`]);
  } finally {
    disconnectAll(second);
  }
  outboundProxy._setRouterForTests(routerFor(proxy, { publicAddresses: ['127.0.0.1'], noProxy: '127.0.0.1' }));
  const third = manager().m;
  try {
    third.connectToBroker(config('mqtt', { id: 'listed', host: '127.0.0.1' }));
    third.connectToBroker(config('wss', { id: 'listed-wss', host: '127.0.0.1', rejectUnauthorized: false }));
    await until(() => ['listed', 'listed-wss'].every((id) => third.getConnection(id).status === 'connected'), 6000, 'no-proxy direct');
    assert.equal(proxy.connects.length, 1, 'no further CONNECT');
  } finally {
    disconnectAll(third);
    await proxy.close();
  }
});

test('link-local and metadata brokers are refused before the proxy is contacted', async () => {
  const proxy = await startConnectProxy();
  outboundProxy._setRouterForTests(routerFor(proxy, { resolves: { 'rebind.cloud.test': ['169.254.169.254'] }, publicAddresses: ['169.254.169.254'] }));
  const { m } = manager();
  try {
    assert.throws(() => m.connectToBroker(config('mqtt', { id: 'a', host: '169.254.169.254' })), (e) => e.code === 'EGRESS_BLOCKED');
    assert.throws(() => m.connectToBroker(config('mqtts', { id: 'b', host: 'metadata.google.internal' })), (e) => e.code === 'EGRESS_BLOCKED');
    // A name that resolves to the metadata address: refused at connect time, on every transport.
    for (const p of PROTOCOLS) m.connectToBroker(config(p, { id: `rebind-${p}`, host: 'rebind.cloud.test', reconnect: false }));
    await until(() => PROTOCOLS.every((p) => m.getConnection(`rebind-${p}`).lastError), 6000, 'refusals');
    for (const p of PROTOCOLS) assert.match(m.getConnection(`rebind-${p}`).lastError, /link-local or cloud-metadata/, p);
    assert.equal(proxy.connects.length, 0, 'the proxy never saw any of them');
  } finally {
    disconnectAll(m);
    await proxy.close();
  }
});

test('proxy failures name the proxy hop, retry like any failed connect, and recover when the proxy does', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  const P = proxy.hostPort.replace(/\./g, '\\.');
  outboundProxy._setRouterForTests(routerFor(proxy));
  const crashes = [];
  const onCrash = (e) => crashes.push(e);
  process.on('uncaughtException', onCrash);
  process.on('unhandledRejection', onCrash);
  const { m, events } = manager();
  try {
    proxy.mode = 403;
    for (const p of PROTOCOLS) m.connectToBroker(config(p, { reconnectPeriod: 80 }));
    await until(() => PROTOCOLS.every((p) => /403/.test(m.getConnection(p).lastError || '')), 6000, '403 reported');
    for (const p of PROTOCOLS) {
      const c = m.getConnection(p);
      assert.match(c.lastError, new RegExp(`^proxy ${P} refused the tunnel to ${BROKER.replace(/\./g, '\\.')}:${port(p)}: 403 Forbidden`), p);
      assert.notEqual(c.status, 'connected');
    }
    // It keeps retrying on the normal reconnect period (several CONNECTs per broker), not in a tight loop.
    await until(() => PROTOCOLS.every((p) => m.getConnection(p).reconnectCount >= 2), 6000, 'reconnect attempts counted');
    const perSecond = proxy.connects.length;
    assert.ok(perSecond < 400, `no retry storm (${perSecond} CONNECTs)`);

    proxy.mode = 'close';
    await until(() => PROTOCOLS.every((p) => /closed the connection before the tunnel/.test(m.getConnection(p).lastError || '')), 6000, 'proxy closing reported');
    assert.match(m.getConnection('mqtts').lastError, new RegExp(`^proxy ${P} closed the connection before the tunnel to`));

    proxy.mode = 'close-after';
    await until(() => PROTOCOLS.every((p) => /through proxy|closed|hang up|ECONNRESET/i.test(m.getConnection(p).lastError || '') && !/before the tunnel/.test(m.getConnection(p).lastError)), 8000, 'mid-tunnel close reported').catch((e) => {
      throw new Error(`${e.message}: ${PROTOCOLS.map((p) => `${p}=${m.getConnection(p).lastError}`).join(' | ')}`);
    });
    assert.match(m.getConnection('mqtt').lastError, new RegExp(`through proxy ${P} was closed before the target answered`));
    assert.match(m.getConnection('mqtts').lastError, new RegExp(`through proxy ${P} was closed during the TLS handshake`));
    assert.match(m.getConnection('wss').lastError, new RegExp(`through proxy ${P} was closed during the TLS handshake`));
    assert.match(m.getConnection('ws').lastError, new RegExp(`\\(through proxy ${P}\\)$`), 'an error of the WebSocket layer still names the hop');

    // Wrong password: 407, and the message does not echo any credential.
    proxy.auth = { user: 'plant', password: 'changed-on-the-proxy' };
    proxy.mode = 'ok';
    await until(() => PROTOCOLS.every((p) => /407/.test(m.getConnection(p).lastError || '')), 6000, '407 reported');
    assert.match(m.getConnection('wss').lastError, new RegExp(`^proxy ${P} refused the tunnel to .*: 407 Proxy Authentication Required \\(check the user and password in MANIFOLD_PROXY\\)$`));
    assert.ok(PROTOCOLS.every((p) => m.getConnection(p).status !== 'connected'));

    // The proxy is fixed: every broker connects on its next retry, without a restart.
    proxy.auth = { user: 'plant', password: PASSWORD };
    await until(() => PROTOCOLS.every((p) => m.getConnection(p).status === 'connected'), 8000, 'recovered');
    for (const p of PROTOCOLS) assert.equal(m.getConnection(p).lastError, null, p);

    assertNoSecret(assert, m.getConnections(), 'connections after failures');
    assertNoSecret(assert, events, 'socket events after failures');
    assert.deepEqual(crashes, [], 'no uncaught error');
  } finally {
    disconnectAll(m);
    process.removeListener('uncaughtException', onCrash);
    process.removeListener('unhandledRejection', onCrash);
  }
  await until(() => proxy.openSockets() === 0, 4000, 'no proxy socket left open');
  await proxy.close();
});

test('an unreachable proxy is reported as such; a hanging proxy ends in the tunnel timeout', async () => {
  const dead = net.createServer();
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));
  outboundProxy._setRouterForTests(routerFor({ url: `http://plant:${PASSWORD}@127.0.0.1:${deadPort}` }));
  const { m, events } = manager();
  try {
    m.connectToBroker(config('mqtts', { reconnectPeriod: 80 }));
    await until(() => m.getConnection('mqtts').lastError, 5000, 'unreachable reported');
    assert.match(m.getConnection('mqtts').lastError, new RegExp(`^proxy 127\\.0\\.0\\.1:${deadPort} is unreachable \\(ECONNREFUSED\\); no tunnel to ${BROKER.replace(/\./g, '\\.')}:${port('mqtts')}$`));
    await until(() => m.getConnection('mqtts').reconnectCount >= 2, 5000, 'keeps retrying');
    assertNoSecret(assert, events, 'events');
  } finally {
    disconnectAll(m);
  }

  const proxy = await startConnectProxy({ mode: 'hang' });
  outboundProxy._setRouterForTests(routerFor(proxy));
  const second = manager().m;
  try {
    second.connectToBroker(config('mqtt', { timeout: 300, reconnect: false }));
    await until(() => second.getConnection('mqtt').lastError, 5000, 'timeout reported');
    assert.match(second.getConnection('mqtt').lastError, /did not open the tunnel to broker\.cloud\.test:\d+ within 300 ms|connack timeout/);
  } finally {
    disconnectAll(second);
    await until(() => proxy.openSockets() === 0, 4000, 'the hanging tunnel request was closed');
    await proxy.close();
  }
});

test('without a proxy the connection options are exactly what they were', () => {
  outboundProxy._setRouterForTests(outboundProxy.createRouter({ config: null }));
  const { m } = manager();
  const seen = [];
  m._mqttConnect = (url, options) => {
    seen.push({ url, options });
    return Object.assign(new (require('events').EventEmitter)(), { end() {}, connected: false });
  };
  for (const p of PROTOCOLS) m.connectToBroker(config(p, { host: 'broker.example.com' }));
  const byProtocol = Object.fromEntries(seen.map((s) => [new URL(s.url).protocol.replace(':', ''), s.options]));
  assert.equal(typeof byProtocol.mqtt.customStream, 'function');
  assert.match(String(byProtocol.mqtt.customStream), /net\.createConnection/);
  assert.equal(byProtocol.mqtts.customStream, undefined);
  assert.deepEqual(Object.keys(byProtocol.ws.wsOptions), ['lookup']);
  assert.deepEqual(Object.keys(byProtocol.wss.wsOptions), ['lookup']);
  for (const p of PROTOCOLS) assert.equal(m.getConnection(p).route, null);
});
