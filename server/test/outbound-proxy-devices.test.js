'use strict';

// URL devices through the outbound proxy: HTTP/JSON, MTConnect, Matter server and Z-Wave JS.
// The MAIN process decides (DeviceManager._target) and marks the device `pinned.proxy`; the driver
// (in a child process in production) reads the proxy settings from the environment it inherited.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');

const outboundProxy = require('../services/outboundProxy');
const { DeviceManager } = require('../services/deviceManager');
const OpcuaManager = require('../services/opcuaManager');
const httpjson = require('../drivers/httpjson');
const mtconnect = require('../drivers/mtconnect');
const matter = require('../drivers/matterserver');
const zwave = require('../drivers/zwavejs');
const { HttpClient, normalizeConnection } = require('../drivers/common/httpClient');
const { WsClient } = require('../drivers/common/wsClient');
const { startConnectProxy } = require('./support/connectProxySimulator');
const { startHttpJsonSimulator } = require('./support/httpJsonSimulator');
const { startMtconnectSimulator } = require('./support/mtconnectSimulator');
const { startMatterServerSimulator } = require('./support/matterServerSimulator');
const { startZwaveJsServerSimulator } = require('./support/zwaveJsServerSimulator');
const { startWsServer } = require('./support/wsTestServer');
const { FINGERPRINT256 } = require('./support/tlsFixture');
const { certFor, routerFor, until, assertNoSecret, PASSWORD } = require('./support/proxyTestKit');

const PROXIED = { addresses: [], proxy: true };
const LIMITS = { requestDeadlineMs: 2000, connectTimeoutMs: 2000 };
const savedEnv = { proxy: process.env.MANIFOLD_PROXY, noProxy: process.env.MANIFOLD_NO_PROXY, loop: process.env.MANIFOLD_ALLOW_LOOPBACK_DEVICES, priv: process.env.MANIFOLD_ALLOW_PRIVATE_TARGETS };

const cleanups = [];
test.after(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
  for (const [k, v] of [['MANIFOLD_PROXY', savedEnv.proxy], ['MANIFOLD_NO_PROXY', savedEnv.noProxy], ['MANIFOLD_ALLOW_LOOPBACK_DEVICES', savedEnv.loop], ['MANIFOLD_ALLOW_PRIVATE_TARGETS', savedEnv.priv]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  outboundProxy._setRouterForTests(null);
});

/** Put the proxy in the environment, the way a driver process sees it. */
function useEnvProxy(proxy) {
  process.env.MANIFOLD_PROXY = proxy.url;
  outboundProxy._setRouterForTests(null); // re-read the environment
}

async function readAll(drv) {
  const out = {};
  for (const r of drv.plan()) {
    const res = await drv.execute(r, 2000);
    assert.equal(res.ok, true, JSON.stringify(res));
    for (const x of res.results) out[x.key] = x;
  }
  return out;
}

test('HTTP/JSON: http and https (pinned fingerprint) devices are read through the tunnel by NAME', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  useEnvProxy(proxy);
  const plain = await startHttpJsonSimulator({ docs: { '/meter': { power: 12.5 } } });
  const secure = await startHttpJsonSimulator({ tls: true, docs: { '/meter': { power: 99 } } });
  cleanups.push(plain.close, secure.close);
  const tags = [{ key: 'p', address: '/meter#$.power', type: 'number' }];

  const a = httpjson.createDriver({ id: 'a', name: 'a', protocol: 'http-json', host: 'meter.cloud.test', port: plain.port, scheme: 'http', limits: LIMITS, tags, pinned: PROXIED });
  cleanups.push(() => a.close());
  await a.connect();
  assert.equal((await readAll(a)).p.v, 12.5);
  assert.equal(plain.requests[0].headers.host, `meter.cloud.test:${plain.port}`);
  assert.equal(plain.requests[0].headers['proxy-authorization'], undefined);

  const b = httpjson.createDriver({ id: 'b', name: 'b', protocol: 'http-json', host: 'secure-meter.cloud.test', port: secure.port, scheme: 'https', tlsFingerprint256: FINGERPRINT256, limits: LIMITS, tags, pinned: PROXIED });
  cleanups.push(() => b.close());
  await b.connect();
  assert.equal((await readAll(b)).p.v, 99);

  // A wrong fingerprint is refused inside the tunnel: nothing is sent to the device.
  const before = secure.requests.length;
  const c = httpjson.createDriver({ id: 'c', name: 'c', protocol: 'http-json', host: 'secure-meter.cloud.test', port: secure.port, scheme: 'https', tlsFingerprint256: FINGERPRINT256.replace(/^1E/, '2E'), limits: LIMITS, tags, pinned: PROXIED });
  cleanups.push(() => c.close());
  await assert.rejects(c.connect(), /fingerprint/);
  assert.equal(secure.requests.length, before);

  assert.deepEqual([...new Set(proxy.connects.map((x) => x.target))].sort(), [`meter.cloud.test:${plain.port}`, `secure-meter.cloud.test:${secure.port}`].sort());
  assert.ok(proxy.connects.every((x) => /^Basic /.test(x.authorization)));

  // The same device without the proxy mark connects directly (and cannot: the name does not exist).
  const d = httpjson.createDriver({ id: 'd', name: 'd', protocol: 'http-json', host: '127.0.0.1', port: plain.port, scheme: 'http', limits: LIMITS, tags });
  cleanups.push(() => d.close());
  const n = proxy.connects.length;
  await d.connect();
  assert.equal(proxy.connects.length, n, 'an unmarked device never touches the proxy, whatever the environment says');
});

test('HTTP client: https with a CA is verified against the device name inside the tunnel', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const config = outboundProxy.parseProxyEnv({ MANIFOLD_PROXY: proxy.url });
  const pair = certFor('gateway.cloud.test');
  const sockets = new Set();
  const server = https.createServer(pair, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":1}');
  });
  server.on('connection', (s) => sockets.add(s));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => {
    for (const s of sockets) s.destroy();
    server.close(() => r());
  }));
  const make = (host, tlsCa) => new HttpClient({ device: { pinned: PROXIED }, host, port: server.address().port, conn: normalizeConnection({ scheme: 'https', tlsCa }).value, proxy: config, keepAlive: false });
  const good = make('gateway.cloud.test', pair.cert);
  const res = await good.get('/x', { timeoutMs: 3000 });
  assert.equal(res.status, 200);
  good.close();
  const wrongName = make('other.cloud.test', pair.cert);
  await assert.rejects(wrongName.get('/x', { timeoutMs: 3000 }), (e) => e.kind === 'tls');
  wrongName.close();
  const noCa = make('gateway.cloud.test', undefined);
  await assert.rejects(noCa.get('/x', { timeoutMs: 3000 }), (e) => e.kind === 'tls');
  noCa.close();
  assert.deepEqual(proxy.connects.map((c) => c.host), ['gateway.cloud.test', 'other.cloud.test', 'gateway.cloud.test']);
  await until(() => proxy.openSockets() === 0, 3000, 'tunnels closed');
});

test('MTConnect agent through the tunnel', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  useEnvProxy(proxy);
  const sim = await startMtconnectSimulator();
  cleanups.push(sim.close);
  const drv = mtconnect.createDriver({ id: 'm', name: 'agent', protocol: 'mtconnect', host: 'agent.cloud.test', port: sim.port, limits: LIMITS, tags: [], pinned: PROXIED });
  cleanups.push(() => drv.close());
  await drv.connect();
  assert.deepEqual([...new Set(proxy.connects.map((c) => c.target))], [`agent.cloud.test:${sim.port}`]);
});

test('Matter server and Z-Wave JS (WebSocket, ws and wss) through the tunnel', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  useEnvProxy(proxy);
  const m = await startMatterServerSimulator();
  const z = await startZwaveJsServerSimulator({ tls: true });
  cleanups.push(m.close, z.close);
  const md = matter.createDriver({ id: 'm1', name: 'Matter', protocol: 'matter-server', host: 'matter.cloud.test', port: m.port, path: '/ws', options: {}, limits: LIMITS, pollGroups: [{ id: 'default', intervalMs: 200 }], tags: [], pinned: PROXIED });
  cleanups.push(() => md.close());
  await md.connect();
  const zd = zwave.createDriver({ id: 'z1', name: 'Z-Wave', protocol: 'zwave-js', host: 'zwave.cloud.test', port: z.port, scheme: 'wss', tlsFingerprint256: FINGERPRINT256, options: {}, limits: LIMITS, pollGroups: [{ id: 'default', intervalMs: 200 }], tags: [], pinned: PROXIED });
  cleanups.push(() => zd.close());
  const info = await zd.connect();
  assert.equal(info.nodeCount, 5);
  assert.deepEqual(proxy.connects.map((c) => c.target).sort(), [`matter.cloud.test:${m.port}`, `zwave.cloud.test:${z.port}`].sort());
  await md.close();
  await zd.close();
  await until(() => proxy.openSockets() === 0, 3000, 'tunnels closed with the drivers');
});

test('WebSocket client: wss verified against the bridge name; proxy failures are named; no socket is left', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  const config = outboundProxy.parseProxyEnv({ MANIFOLD_PROXY: proxy.url });
  const pair = certFor('bridge.cloud.test');
  const server = await startWsServer({ path: '/ws', tlsOptions: pair, onConnection: (peer) => peer.send('hello') });
  cleanups.push(server.close);
  const make = (extra = {}) => new WsClient({ address: 'bridge.cloud.test', hostname: 'bridge.cloud.test', port: server.port, path: '/ws', secure: true, tls: { ca: pair.cert }, proxy: config, connectTimeoutMs: 2000, ...extra });
  const ws = make();
  const first = new Promise((r) => ws.once('message', r));
  await ws.connect();
  assert.equal(await first, 'hello');
  assert.equal(server.requests[0].headers.host, `bridge.cloud.test:${server.port}`);
  ws.close();

  await assert.rejects(make({ tls: {} }).connect(), (e) => e.kind === 'tls');
  await assert.rejects(make({ hostname: 'other.cloud.test' }).connect(), (e) => e.kind === 'tls');

  proxy.mode = 403;
  await assert.rejects(make().connect(), (e) => {
    assert.match(e.message, new RegExp(`^proxy 127\\.0\\.0\\.1:${proxy.port} refused the tunnel to bridge\\.cloud\\.test:${server.port}: 403 Forbidden`));
    assertNoSecret(assert, e.message, 'ws error');
    return true;
  });
  proxy.mode = 'hang';
  await assert.rejects(make({ connectTimeoutMs: 200 }).connect(), /did not open the tunnel|no WebSocket handshake within/);
  proxy.mode = 'close-after';
  await assert.rejects(make().connect(), /closed|hang up|ECONNRESET|disconnected/i);
  await until(() => proxy.openSockets() === 0, 3000, 'no socket left at the proxy');

  // A device marked proxied in a process without proxy settings fails clearly instead of connecting directly.
  delete process.env.MANIFOLD_PROXY;
  outboundProxy._setRouterForTests(null);
  await assert.rejects(new WsClient({ address: 'bridge.cloud.test', hostname: 'bridge.cloud.test', port: server.port, path: '/ws', proxied: true }).connect(), /MANIFOLD_PROXY is not set in the driver process/);
});

// ---- the decision in the main process ------------------------------------------------

function memoryProfiles() {
  const data = { devices: {}, deviceProfiles: {}, bindings: {} };
  return {
    data,
    listIn: (c) => Object.values(data[c] || {}),
    getIn: (c, id) => (data[c] || {})[id] || null,
    upsertIn(c, id, obj) {
      data[c][id] = { ...obj, id };
      return data[c][id];
    },
    removeIn(c, id) {
      if (!data[c][id]) return false;
      delete data[c][id];
      return true;
    }
  };
}

test('device manager: URL devices on public targets are marked for the proxy; everything else keeps the guard and its pins', async () => {
  delete process.env.MANIFOLD_ALLOW_LOOPBACK_DEVICES;
  delete process.env.MANIFOLD_ALLOW_PRIVATE_TARGETS;
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const resolves = { 'lan-meter.cloud.test': ['192.168.5.20'], 'rebind.cloud.test': ['169.254.169.254'], 'public.cloud.test': ['8.8.8.8'] };
  const router = routerFor(proxy, { resolves, noProxy: 'listed.cloud.test' });
  const lookup = async (host, opts) => {
    if (!resolves[host]) throw new Error(`ENOTFOUND ${host}`);
    const list = resolves[host].map((address) => ({ address, family: 4 }));
    return opts && opts.all ? list : list[0];
  };
  const dm = new DeviceManager({ profiles: memoryProfiles(), lookup, proxyRouter: router });
  const dev = (protocol, host) => ({ id: 'x', protocol, host, port: 80, tags: [] });

  // Public or only-the-proxy-knows-it targets of the four URL drivers: through the proxy, nothing pinned.
  for (const protocol of ['http-json', 'mtconnect', 'matter-server', 'zwave-js']) {
    assert.deepEqual(await dm._target(dev(protocol, 'meter.cloud.test')), { addresses: [], proxy: true }, protocol);
    assert.deepEqual(await dm._target(dev(protocol, '8.8.8.8')), { addresses: [], proxy: true }, protocol);
    assert.deepEqual(await dm._target(dev(protocol, 'public.cloud.test')), { addresses: [], proxy: true }, protocol);
  }
  assert.deepEqual(dm._pinned(dev('http-json', 'meter.cloud.test'), { addresses: [], proxy: true }).pinned, PROXIED);

  // Fieldbus and UDP drivers never use the proxy: the guard applies as before (an unknown name is an error).
  for (const protocol of ['modbus-tcp', 's7', 'ethernet-ip', 'snmp', 'bacnet-ip', 'coap']) {
    await assert.rejects(dm._target(dev(protocol, 'meter.cloud.test')), (e) => e.code === 'EGRESS_BLOCKED', protocol);
    assert.deepEqual(await dm._target(dev(protocol, 'public.cloud.test')), { addresses: ['8.8.8.8'], proxy: false }, protocol);
  }

  // The device rules for private, loopback and link-local are untouched by the proxy.
  await assert.rejects(dm._target(dev('http-json', '192.168.5.20')), /private\/internal address/);
  await assert.rejects(dm._target(dev('http-json', 'lan-meter.cloud.test')), /private\/internal address/);
  await assert.rejects(dm._target(dev('http-json', '127.0.0.1')), /loopback/);
  await assert.rejects(dm._target(dev('http-json', '169.254.169.254')), (e) => e.code === 'EGRESS_BLOCKED');
  await assert.rejects(dm._target(dev('http-json', 'rebind.cloud.test')), (e) => e.code === 'EGRESS_BLOCKED');
  await assert.rejects(dm._target(dev('http-json', 'metadata.google.internal')), (e) => e.code === 'EGRESS_BLOCKED');
  // A no-proxy name goes to the guard, which (as without a proxy) needs it to resolve.
  await assert.rejects(dm._target(dev('http-json', 'listed.cloud.test')), (e) => e.code === 'EGRESS_BLOCKED');

  // With the opt-ins, private and loopback devices are direct and pinned, exactly as without a proxy.
  process.env.MANIFOLD_ALLOW_PRIVATE_TARGETS = '1';
  process.env.MANIFOLD_ALLOW_LOOPBACK_DEVICES = '1';
  assert.deepEqual(await dm._target(dev('http-json', 'lan-meter.cloud.test')), { addresses: ['192.168.5.20'], proxy: false });
  assert.deepEqual(await dm._target(dev('http-json', '127.0.0.1')), { addresses: ['127.0.0.1'], proxy: false });
  assert.equal(proxy.connects.length, 0, 'deciding never contacts the proxy');

  // Without a proxy the manager asks the guard only.
  const plain = new DeviceManager({ profiles: memoryProfiles(), lookup, proxyRouter: outboundProxy.createRouter({ config: null }) });
  await assert.rejects(plain._target(dev('http-json', 'meter.cloud.test')), (e) => e.code === 'EGRESS_BLOCKED');
  assert.deepEqual(await plain._target(dev('http-json', 'public.cloud.test')), { addresses: ['8.8.8.8'], proxy: false });
});

test('end to end: a driver process inherits the proxy settings and reads an HTTP/JSON device through the tunnel', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  process.env.MANIFOLD_PROXY = proxy.url; // inherited by the forked driver host
  const sim = await startHttpJsonSimulator({ docs: { '/meter': { power: 7.25 } } });
  cleanups.push(sim.close);
  const profiles = memoryProfiles();
  const states = [];
  const devices = new DeviceManager({
    profiles,
    io: { emit: (name, payload) => states.push({ name, payload }) },
    proxyRouter: routerFor(proxy),
    rebindCheckMs: 0,
    supervisorOptions: { backoff: { initialMs: 30, maxMs: 100 }, heartbeatMs: 200 }
  });
  await devices.start();
  cleanups.push(() => devices.stop());
  const input = {
    name: 'Cloud meter',
    protocol: 'http-json',
    host: 'meter.cloud.test', // resolves nowhere: only the proxy can reach it
    port: sim.port,
    scheme: 'http',
    limits: { requestDeadlineMs: 1500, connectTimeoutMs: 1500 },
    pollGroups: [{ id: 'fast', intervalMs: 100 }],
    tags: [{ key: 'p', address: '/meter#$.power', type: 'number', pollGroup: 'fast' }]
  };
  const tested = await devices.test(input);
  assert.equal(tested.ok, true, JSON.stringify(tested));
  const saved = await devices.save(input);
  await until(() => devices.getValues(saved.id).p?.v === 7.25, 10000, 'a value read through the proxy by the driver process');
  assert.ok(proxy.connects.length >= 1 && proxy.connects.every((c) => c.target === `meter.cloud.test:${sim.port}` && c.status === 200 && /^Basic /.test(c.authorization)));
  assert.equal(profiles.getIn('devices', saved.id).pinned, undefined, 'the proxy mark is runtime state, never stored');
  assertNoSecret(assert, devices.list(), 'device list');
  assertNoSecret(assert, states, 'device events');

  // The proxy starts refusing: the device goes offline with the proxy named, and comes back by itself.
  proxy.mode = 403;
  proxy.dropTunnels();
  await until(() => /proxy 127\.0\.0\.1:\d+ refused the tunnel to meter\.cloud\.test:\d+: 403/.test(JSON.stringify(devices.list().find((d) => d.id === saved.id).status)), 10000, 'the proxy refusal shown on the device');
  assertNoSecret(assert, devices.list(), 'device list after failure');
  proxy.mode = 'ok';
  sim.setJson?.('/meter', { power: 8.5 });
  await until(() => devices.list().find((d) => d.id === saved.id).status.state === 'online', 10000, 'recovered');
});

test('OPC UA stays direct: with a proxy configured the connection says so', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const router = routerFor(proxy, { resolves: { 'plc.cloud.test': ['10.0.0.9'] } });
  assert.match(await OpcuaManager.directOnlyNote('opc.tcp://ua.cloud.test:4840/server', router), new RegExp(`^OPC UA does not use the outbound proxy \\(127\\.0\\.0\\.1:${proxy.port}\\); this server is contacted directly$`));
  assert.match(await OpcuaManager.directOnlyNote('opc.tcp://8.8.8.8:4840', router), /does not use the outbound proxy/);
  assert.equal(await OpcuaManager.directOnlyNote('opc.tcp://plc.cloud.test:4840', router), null, 'a LAN server would be direct anyway');
  assert.equal(await OpcuaManager.directOnlyNote('opc.tcp://127.0.0.1:4840', router), null);
  assert.equal(await OpcuaManager.directOnlyNote('opc.tcp://ua.cloud.test:4840', outboundProxy.createRouter({ config: null })), null, 'no proxy, no note');
  assert.equal(proxy.connects.length, 0);
});
