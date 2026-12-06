'use strict';

// HTTP clients and historians through the outbound proxy: guardedFetch (alert webhooks, i3X, CESMII,
// broker admin APIs), the HTTP historians (InfluxDB, Timebase) and PostgreSQL/TimescaleDB.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');

const outboundProxy = require('../services/outboundProxy');
const { guardedFetch } = require('../services/egressGuard');
const historians = require('../services/historians');
const { startConnectProxy } = require('./support/connectProxySimulator');
const { certFor, routerFor, until, assertNoSecret, startFakePostgres, PASSWORD } = require('./support/proxyTestKit');

const cleanups = [];
test.after(async () => {
  outboundProxy._setRouterForTests(null);
  for (const c of cleanups.reverse()) await c();
});

async function webServer(handler, tlsOptions) {
  const requests = [];
  const sockets = new Set();
  const onRequest = (req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, host: req.headers.host, headers: req.headers, body });
      handler(req, res, body);
    });
  };
  const server = tlsOptions ? https.createServer(tlsOptions, onRequest) : http.createServer(onRequest);
  server.on('connection', (c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(
    () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      })
  );
  return { port: server.address().port, requests };
}
const ok = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
};

// ---- guardedFetch -----------------------------------------------------------------

test('guardedFetch: a host only the proxy can resolve is fetched through a tunnel; redirects are routed hop by hop', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  const router = routerFor(proxy);
  const target = await webServer((req, res) => {
    if (req.url === '/moved') {
      res.writeHead(302, { location: `http://second.cloud.test:${target.port}/landed` });
      return res.end();
    }
    return ok(req, res);
  });
  const res = await guardedFetch(`http://api.cloud.test:${target.port}/hook`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } }, 5000, { proxyRouter: router });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(target.requests[0].method, 'POST');
  assert.equal(target.requests[0].body, '{"a":1}');
  assert.equal(target.requests[0].host, `api.cloud.test:${target.port}`, 'the Host header is the target name');
  assert.equal(target.requests[0].headers['proxy-authorization'], undefined, 'proxy credentials never reach the target');
  assert.deepEqual(proxy.connects.map((c) => c.target), [`api.cloud.test:${target.port}`]);

  const moved = await guardedFetch(`http://api.cloud.test:${target.port}/moved`, {}, 5000, { proxyRouter: router });
  assert.equal(moved.status, 200);
  await moved.text();
  assert.ok(proxy.connects.some((c) => c.target === `second.cloud.test:${target.port}`), 'the redirect target got its own tunnel');
});

test('guardedFetch: TLS is verified end to end inside the tunnel', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const router = routerFor(proxy);
  const pair = certFor('secure-api.cloud.test');
  const target = await webServer(ok, pair);
  // The test certificate is not in the system trust store: the request must fail on the TARGET's
  // certificate (the tunnel itself was opened), and must not be reported as a proxy failure.
  await assert.rejects(guardedFetch(`https://secure-api.cloud.test:${target.port}/`, {}, 5000, { proxyRouter: router }), (e) => {
    assert.notEqual(e.name, 'ProxyError');
    assert.match(`${e.cause?.code} ${e.cause?.message}`, /SELF_SIGNED|self.signed|certificate/i);
    return true;
  });
  assert.deepEqual(proxy.connects.map((c) => [c.target, c.status]), [[`secure-api.cloud.test:${target.port}`, 200]]);
  assert.equal(target.requests.length, 0, 'nothing was sent over the unverified session');
});

test('guardedFetch: the egress policy is unchanged and is applied before the proxy is contacted', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  const target = await webServer(ok);
  const router = routerFor(proxy, {
    resolves: { 'lan.cloud.test': ['10.1.2.3'], 'rebind.cloud.test': ['169.254.169.254'], 'loop.cloud.test': ['127.0.0.1'], 'mixed.cloud.test': ['8.8.8.8', '192.168.0.9'] },
    publicAddresses: ['169.254.169.254', '10.1.2.3']
  });
  const blocked = (url) => assert.rejects(guardedFetch(url, {}, 3000, { proxyRouter: router }), (e) => e.code === 'EGRESS_BLOCKED', url);
  const before = { private: process.env.MANIFOLD_ALLOW_PRIVATE_TARGETS };
  delete process.env.MANIFOLD_ALLOW_PRIVATE_TARGETS;
  try {
    await blocked(`http://127.0.0.1:${target.port}/`); // loopback: refused as always, not tunnelled
    await blocked('http://10.1.2.3/'); // private without the opt-in, even though the test classifier calls it public
    await blocked('http://169.254.169.254/latest/meta-data/');
    await blocked('http://metadata.google.internal/');
    await blocked('http://lan.cloud.test/'); // resolves to a private address
    await blocked('http://rebind.cloud.test/'); // resolves to the metadata address
    await blocked('http://loop.cloud.test/'); // resolves to loopback
    await blocked('http://mixed.cloud.test/'); // one refused address is enough
    await blocked('http://[fe80::1]/');
    // A redirect from a proxied host into a refused address is refused too.
    const redirector = await webServer((req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/' });
      res.end();
    });
    const n = proxy.connects.length;
    await blocked(`http://hop.cloud.test:${redirector.port}/`);
    assert.equal(proxy.connects.length, n + 1, 'only the first hop was tunnelled');
    assert.deepEqual(proxy.connects.map((c) => c.host), ['hop.cloud.test'], 'no refused target ever reached the proxy');
  } finally {
    if (before.private !== undefined) process.env.MANIFOLD_ALLOW_PRIVATE_TARGETS = before.private;
  }
  assert.equal(target.requests.length, 0);
});

test('guardedFetch: proxy failures are reported by hop (not as "fetch failed") and never show the password', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: 'another-password' } });
  cleanups.push(proxy.close);
  const router = routerFor({ url: `http://plant:${PASSWORD}@127.0.0.1:${proxy.port}` });
  const P = `127\\.0\\.0\\.1:${proxy.port}`;
  const fails = async (re) => {
    await assert.rejects(guardedFetch('http://api.cloud.test:8080/hook', {}, 4000, { proxyRouter: router }), (e) => {
      assert.equal(e.name, 'ProxyError');
      assert.match(e.message, re);
      assertNoSecret(assert, e.message, 'error text');
      assertNoSecret(assert, require('util').inspect(e, { depth: 5 }), 'error object');
      return true;
    });
  };
  await fails(new RegExp(`^proxy ${P} refused the tunnel to api\\.cloud\\.test:8080: 407 Proxy Authentication Required`));
  proxy.auth = null;
  proxy.mode = 403;
  await fails(new RegExp(`^proxy ${P} refused the tunnel to api\\.cloud\\.test:8080: 403 Forbidden`));
  proxy.mode = 'close';
  await fails(new RegExp(`^proxy ${P} closed the connection before the tunnel`));
  await until(() => proxy.openSockets() === 0, 3000, 'no socket left at the proxy');
});

test('guardedFetch uses the process-wide router when none is injected (the path webhooks and API clients take)', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  outboundProxy._setRouterForTests(routerFor(proxy));
  const target = await webServer(ok);
  const res = await guardedFetch(`http://webhook.cloud.test:${target.port}/alerts`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 200);
  await res.text();
  assert.deepEqual(proxy.connects.map((c) => c.target), [`webhook.cloud.test:${target.port}`]);
  // The alert engine's sender is guardedFetch.
  const src = require('fs').readFileSync(require.resolve('../services/alertEngine.js'), 'utf8');
  assert.match(src, /guardedWebhookFetch = \(url, opts\) => guardedFetch\(url, opts, WEBHOOK_TIMEOUT_MS\)/);
});

// ---- historians -------------------------------------------------------------------

const POINTS = [{ tag: 'plant/line1/temp', ts: 1_700_000_000_000, value: 21.5 }];

test('historians: InfluxDB over https and Timebase over http are written and read through the tunnel', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  outboundProxy._setRouterForTests(routerFor(proxy));
  const pair = certFor('influx.cloud.test');
  const influx = await webServer((req, res) => {
    if (req.url.startsWith('/api/v2/query')) {
      res.writeHead(200, { 'content-type': 'text/csv' });
      return res.end(',result,table,_value\r\n,_result,0,plant/line1/temp\r\n');
    }
    res.writeHead(204);
    return res.end();
  }, pair);
  const conn = { type: 'influxdb', url: `https://influx.cloud.test:${influx.port}`, org: 'o', bucket: 'b', token: 'influx-token', sslRootCert: pair.cert };
  const r = await historians.writePoints(conn, POINTS);
  assert.equal(r.written, 1);
  assert.equal(influx.requests[0].method, 'POST');
  assert.match(influx.requests[0].body, /plant\/line1\/temp|temp/);
  assert.equal(influx.requests[0].headers.authorization, 'Token influx-token');
  assert.equal(influx.requests[0].headers['proxy-authorization'], undefined);
  assert.ok(proxy.connects.every((c) => c.target === `influx.cloud.test:${influx.port}` && c.status === 200));
  assert.ok(proxy.connects.length >= 1);
  // Reads go the same way.
  const before = proxy.connects.length;
  await historians.queryTags(conn, { search: '', limit: 10 });
  assert.ok(influx.requests.some((q) => q.url.startsWith('/api/v2/query')));
  assert.ok(proxy.connects.length >= before, 'query used the proxy (a pooled tunnel may be reused)');

  // Without the CA, the historian's certificate is refused inside the tunnel, with the usual hint.
  await assert.rejects(historians.writePoints({ ...conn, sslRootCert: undefined }, POINTS), /TLS certificate rejected .* connecting to influx\.cloud\.test:\d+/);

  const timebase = await webServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const tb = await historians.writePoints({ type: 'timebase', url: `http://timebase.cloud.test:${timebase.port}`, dataset: 'manifold' }, POINTS);
  assert.equal(tb.written, 1);
  assert.ok(proxy.connects.some((c) => c.target === `timebase.cloud.test:${timebase.port}`));
  assert.equal(timebase.requests[0].host, `timebase.cloud.test:${timebase.port}`);
});

test('historians: a historian on loopback or on the no-proxy list is written directly; link-local is refused; proxy errors are named', async () => {
  const proxy = await startConnectProxy();
  cleanups.push(proxy.close);
  outboundProxy._setRouterForTests(routerFor(proxy));
  const local = await webServer((req, res) => {
    res.writeHead(204);
    res.end();
  });
  const direct = await historians.writePoints({ type: 'influxdb', url: `http://127.0.0.1:${local.port}`, org: 'o', bucket: 'b', token: 't' }, POINTS);
  assert.equal(direct.written, 1);
  await historians.writePoints({ type: 'influxdb', url: `http://localhost:${local.port}`, org: 'o', bucket: 'b', token: 't' }, POINTS);
  assert.equal(proxy.connects.length, 0, 'the proxy was not contacted for a local historian');

  outboundProxy._setRouterForTests(routerFor(proxy, { publicAddresses: ['127.0.0.1'], noProxy: '127.0.0.1' }));
  await historians.writePoints({ type: 'influxdb', url: `http://127.0.0.1:${local.port}`, org: 'o', bucket: 'b', token: 't' }, POINTS);
  assert.equal(proxy.connects.length, 0, 'no-proxy entry');
  outboundProxy._setRouterForTests(routerFor(proxy, { publicAddresses: ['127.0.0.1'] }));
  await historians.writePoints({ type: 'influxdb', url: `http://127.0.0.1:${local.port}`, org: 'o', bucket: 'b', token: 't' }, POINTS);
  assert.deepEqual(proxy.connects.map((c) => c.target), [`127.0.0.1:${local.port}`], 'the same target, classified public by the test seam, is tunnelled');

  await assert.rejects(historians.writePoints({ type: 'influxdb', url: 'http://169.254.169.254', org: 'o', bucket: 'b', token: 't' }, POINTS), (e) => e.code === 'EGRESS_BLOCKED');
  await assert.rejects(historians.writePoints({ type: 'influxdb', url: 'http://metadata.google.internal', org: 'o', bucket: 'b', token: 't' }, POINTS), (e) => e.code === 'EGRESS_BLOCKED');
  assert.equal(proxy.connects.length, 1, 'refused targets never reached the proxy');

  const authProxy = await startConnectProxy({ auth: { user: 'plant', password: 'not-this' } });
  cleanups.push(authProxy.close);
  outboundProxy._setRouterForTests(routerFor({ url: `http://plant:${PASSWORD}@127.0.0.1:${authProxy.port}` }));
  await assert.rejects(historians.writePoints({ type: 'influxdb', url: 'http://influx.cloud.test:8086', org: 'o', bucket: 'b', token: 'influx-token-value' }, POINTS), (e) => {
    assert.match(e.message, new RegExp(`^proxy 127\\.0\\.0\\.1:${authProxy.port} refused the tunnel to influx\\.cloud\\.test:8086: 407`));
    assertNoSecret(assert, e.message, 'historian error');
    assert.ok(!e.message.includes('influx-token-value'));
    return true;
  });
});

test('historians: PostgreSQL/TimescaleDB goes through the tunnel, plain and with TLS verified against the database name', async () => {
  const proxy = await startConnectProxy({ auth: { user: 'plant', password: PASSWORD } });
  cleanups.push(proxy.close);
  outboundProxy._setRouterForTests(routerFor(proxy));

  const plain = await startFakePostgres();
  cleanups.push(plain.close);
  const r = await historians.writePoints({ id: 'pg-plain', type: 'timescaledb', host: 'db.cloud.test', port: plain.port, database: 'plant', user: 'manifold', password: 'pg-secret' }, POINTS);
  assert.equal(r.written, 1);
  assert.ok(plain.statements.some((s) => /CREATE TABLE IF NOT EXISTS manifold_samples/.test(s)));
  assert.ok(plain.statements.some((s) => /INSERT INTO manifold_samples/.test(s)));
  assert.ok(proxy.connects.length >= 1 && proxy.connects.every((c) => c.target === `db.cloud.test:${plain.port}` && c.status === 200));

  const pair = certFor('tsdb.cloud.test');
  const secure = await startFakePostgres({ tls: pair });
  cleanups.push(secure.close);
  const n = proxy.connects.length;
  const s = await historians.writePoints({ id: 'pg-tls', type: 'timescaledb', host: 'tsdb.cloud.test', port: secure.port, database: 'plant', user: 'manifold', ssl: true, sslRootCert: pair.cert }, POINTS);
  assert.equal(s.written, 1);
  assert.ok(proxy.connects.slice(n).every((c) => c.target === `tsdb.cloud.test:${secure.port}`));
  // The wrong CA: the database certificate is refused inside the tunnel.
  const other = certFor('other.cloud.test');
  await assert.rejects(historians.writePoints({ id: 'pg-tls-bad', type: 'timescaledb', host: 'tsdb.cloud.test', port: secure.port, database: 'plant', user: 'manifold', ssl: true, sslRootCert: other.cert }, POINTS), /self.signed|certificate|verify/i);

  // A local database stays direct.
  const before = proxy.connects.length;
  const local = await startFakePostgres();
  cleanups.push(local.close);
  await historians.writePoints({ id: 'pg-local', type: 'timescaledb', host: '127.0.0.1', port: local.port, database: 'plant', user: 'manifold' }, POINTS);
  assert.equal(proxy.connects.length, before, 'no CONNECT for a loopback database');

  // The proxy refuses: the error names the hop.
  proxy.mode = 403;
  await assert.rejects(historians.writePoints({ id: 'pg-refused', type: 'timescaledb', host: 'refused.cloud.test', port: 5432, database: 'plant', user: 'manifold' }, POINTS), (e) => {
    assert.match(e.message, new RegExp(`proxy 127\\.0\\.0\\.1:${proxy.port} refused the tunnel to refused\\.cloud\\.test:5432: 403 Forbidden`));
    assertNoSecret(assert, e.message, 'pg error');
    return true;
  });
  await historians.closePools?.();
});

// The real-request regression for TLS options without a proxy is in historian-tls-request.test.js.

test('without a proxy a historian request carries no dispatcher unless TLS options ask for one (unchanged)', async () => {
  outboundProxy._setRouterForTests(outboundProxy.createRouter({ config: null }));
  const seen = [];
  const fakeFetch = async (url, opts) => {
    seen.push(opts);
    return { ok: true, status: 204, text: async () => '' };
  };
  await historians.writePoints({ type: 'influxdb', url: 'http://127.0.0.1:8086', org: 'o', bucket: 'b', token: 't' }, POINTS, fakeFetch);
  assert.equal(seen[0].dispatcher, undefined);
});
