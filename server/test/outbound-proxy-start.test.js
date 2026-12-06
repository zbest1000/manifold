'use strict';

// The REAL server with outbound proxy settings: a malformed value stops the start with one FATAL
// line; a good one is announced, shown by GET /api/system/status, used by a broker connection, and
// its password appears nowhere (log, status, connection list, posture, 409 body, config export,
// socket events, metrics).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const Aedes = require('aedes');
const { io } = require('socket.io-client');

const { startServer } = require('./support/serverProcess');
const { EXIT } = require('../services/lifecycle');
const { startConnectProxy } = require('./support/connectProxySimulator');
const { until, assertNoSecret, PASSWORD } = require('./support/proxyTestKit');

const dirs = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'manifold-proxy-'));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// The environment this test runs in may itself sit behind a proxy: none of that may leak in.
const CLEAN = { MANIFOLD_PROXY: '', MANIFOLD_NO_PROXY: '', MANIFOLD_PROXY_CA: '', MANIFOLD_NO_RESTORE: '' };

test('a malformed proxy setting stops the start with one FATAL line and its own exit code; the value is not echoed', async () => {
  const cases = [
    [{ MANIFOLD_PROXY: `socks5://plant:${PASSWORD}@proxy.plant.example:1080` }, /SOCKS proxies are not supported/],
    [{ MANIFOLD_PROXY: `plant:${PASSWORD}@proxy.plant.example:3128` }, /MANIFOLD_PROXY is not a usable proxy address/],
    [{ MANIFOLD_PROXY: `http://plant:${PASSWORD}@proxy.plant.example:3128/pac` }, /must not have a path/],
    [{ MANIFOLD_PROXY: 'http://proxy.plant.example:3128', MANIFOLD_NO_PROXY: 'ok.example,10.0.0.0/99' }, /MANIFOLD_NO_PROXY: "10\.0\.0\.0\/99"/],
    [{ MANIFOLD_PROXY: 'https://proxy.plant.example:3129', MANIFOLD_PROXY_CA: '/no/such/ca.pem' }, /MANIFOLD_PROXY_CA: cannot read/]
  ];
  for (const [env, re] of cases) {
    const dataDir = tmp();
    const s = await startServer({ dataDir, env: { ...CLEAN, ...env }, expectExit: true });
    const { code } = await s.exited;
    assert.equal(code, EXIT.BAD_SETTING, s.output());
    const fatal = s.output().split('\n').filter((l) => /FATAL/.test(l));
    assert.equal(fatal.length, 1, s.output());
    assert.match(fatal[0], /^\[manifold\] FATAL: /);
    assert.match(fatal[0], re);
    assert.doesNotMatch(s.output(), /listening on/);
    assertNoSecret(assert, s.output(), 'start-up output');
    assert.deepEqual(fs.readdirSync(dataDir), [], 'nothing was created or locked in the data directory');
  }
});

test('HTTPS_PROXY in the environment is not used, and the log says how to turn the proxy on', async () => {
  const s = await startServer({ dataDir: tmp(), env: { ...CLEAN, HTTPS_PROXY: 'http://corp-proxy.example:8080', NO_PROXY: 'localhost' } });
  try {
    const status = await (await fetch(`${s.url}/api/system/status`)).json();
    assert.deepEqual(status.outboundProxy, { enabled: false });
    await until(() => /\[proxy\]/.test(s.output()), 5000, 'the hint in the log');
    assert.match(s.output(), /\[proxy\] HTTPS_PROXY \/ HTTP_PROXY is set in the environment but Manifold does not read it; set MANIFOLD_PROXY/);
  } finally {
    await s.stop();
  }
});

test('without proxy settings the status says so and nothing about a proxy is logged', async () => {
  const s = await startServer({ dataDir: tmp(), env: { ...CLEAN, HTTPS_PROXY: '', HTTP_PROXY: '', https_proxy: '', http_proxy: '' } });
  try {
    const status = await (await fetch(`${s.url}/api/system/status`)).json();
    assert.deepEqual(status.outboundProxy, { enabled: false });
    assert.doesNotMatch(s.output(), /\[proxy\]/);
  } finally {
    await s.stop();
  }
});

test('with a proxy: announced at start, shown in the status, used by a cloud broker; the password is nowhere', async () => {
  const AedesClass = Aedes.Aedes || Aedes;
  const aedes = AedesClass.createBroker ? await AedesClass.createBroker() : new AedesClass();
  const broker = net.createServer(aedes.handle);
  await new Promise((r) => broker.listen(0, '127.0.0.1', r));
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  const s = await startServer({ dataDir: tmp(), env: { ...CLEAN, MANIFOLD_PROXY: proxy.url, MANIFOLD_NO_PROXY: 'historian.plant.example, 10.20.0.0/16' } });
  const socket = io(s.url, { transports: ['websocket'] });
  const events = [];
  socket.onAny((name, payload) => events.push({ name, payload }));
  const seen = [];
  const get = async (p) => {
    const res = await fetch(`${s.url}${p}`);
    const text = await res.text();
    seen.push(`${p} ${res.status} ${text}`);
    return { status: res.status, text, json: () => JSON.parse(text) };
  };
  const post = async (p, body) => {
    const res = await fetch(`${s.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    seen.push(`${p} ${res.status} ${text}`);
    return { status: res.status, text, json: () => JSON.parse(text) };
  };
  try {
    const hp = `127.0.0.1:${proxy.port}`;
    await until(() => /\[proxy\]/.test(s.output()), 5000, 'the proxy line in the log');
    assert.match(s.output(), new RegExp(`\\[proxy\\] outbound proxy http://plant:\\*\\*\\*@${hp.replace(/\./g, '\\.')} \\(MANIFOLD_PROXY\\): connections to public addresses go through it`));
    assert.match(s.output(), /the no-proxy list \(historian\.plant\.example, 10\.20\.0\.0\/16\)/);
    assert.match(s.output(), /OPC UA, fieldbus TCP .* UDP .* and network scans/);

    const status = (await get('/api/system/status')).json();
    assert.equal(status.outboundProxy.enabled, true);
    assert.equal(status.outboundProxy.proxy, hp);
    assert.equal(status.outboundProxy.url, `http://plant:***@${hp}`);
    assert.equal(status.outboundProxy.authentication, 'basic');
    assert.deepEqual(status.outboundProxy.noProxy, ['historian.plant.example', '10.20.0.0/16']);
    assert.ok(status.outboundProxy.proxied.length >= 4 && status.outboundProxy.direct.some((d) => d.kind === 'OPC UA'));

    // A broker whose name only the proxy can resolve.
    const config = { id: 'cloud', name: 'Cloud broker', host: 'broker.cloud.test', port: broker.address().port, protocol: 'mqtt', subscribeFilter: 'a/#' };
    const created = await post('/api/mqtt/brokers', config);
    assert.equal(created.status, 202, created.text);
    await until(async () => (await get('/api/mqtt/brokers/cloud')).json().broker.status === 'connected', 10000, 'broker connected through the proxy');
    assert.deepEqual(proxy.connects.map((c) => [c.target, c.status]), [[`broker.cloud.test:${broker.address().port}`, 200]]);
    assert.deepEqual((await get('/api/mqtt/brokers/cloud')).json().broker.route, { via: 'proxy', proxy: hp });
    assert.equal((await get('/api/mqtt/brokers/cloud/posture')).json().facts.route, `via proxy ${hp}`);
    assert.equal((await get('/api/system/status')).json().mqtt.brokers[0].viaProxy, true);

    // 409: the same broker again.
    const dup = await post('/api/mqtt/brokers', { ...config, id: 'cloud-2' });
    assert.equal(dup.status, 409, dup.text);

    // A failing proxy shows up as such on the connection, and in the socket event.
    proxy.auth = { user: 'plant', password: 'rotated' };
    const failing = await post('/api/mqtt/brokers', { id: 'cloud-3', host: 'second.cloud.test', port: broker.address().port, protocol: 'mqtt', subscribeFilter: 'b/#' });
    assert.equal(failing.status, 202, failing.text);
    await until(async () => /407 Proxy Authentication Required/.test((await get('/api/mqtt/brokers/cloud-3')).json().broker.lastError || ''), 10000, '407 shown on the connection');
    await until(() => events.some((e) => e.name === 'mqtt-error' && /^proxy 127\.0\.0\.1:\d+ refused the tunnel to second\.cloud\.test:\d+: 407/.test(e.payload.error)), 5000, '407 in a socket event');

    await get('/api/mqtt/brokers');
    await get('/api/system/config/export');
    await get('/metrics');
    await get('/api/health');
    await get('/health');

    assertNoSecret(assert, seen.join('\n'), 'HTTP responses');
    assertNoSecret(assert, events, 'socket events');
    assertNoSecret(assert, s.output(), 'server log');
    for (const f of fs.readdirSync(dirs[dirs.length - 1])) {
      const full = path.join(dirs[dirs.length - 1], f);
      if (fs.statSync(full).isFile()) assertNoSecret(assert, fs.readFileSync(full, 'utf8'), `data file ${f}`);
    }
  } finally {
    socket.close();
    await s.stop();
    await proxy.close();
    await new Promise((r) => aedes.close(r));
    broker.close();
  }
  assertNoSecret(assert, s.output(), 'server log after shutdown');
});
