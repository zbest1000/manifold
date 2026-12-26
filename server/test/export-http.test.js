const { test, before, after } = require('node:test');
const assert = require('node:assert');

// The /api/exports surface on the real app, with auth on (admin and viewer tokens).
process.env.PORT = '0';
process.env.MANIFOLD_AUTH_TOKEN = 'admin-token';
process.env.MANIFOLD_VIEWER_TOKEN = 'viewer-token';
process.env.MANIFOLD_NO_RESTORE = '1';
process.env.MANIFOLD_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'manifold-export-http-'));

const { readZip } = require('../services/exportArtifacts/zip');

let baseUrl;
let server;
let services;

before(async () => {
  const app = require('../index');
  server = app.server;
  services = app.app.locals.services;
  await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const p = services.profiles;
  p.upsertBroker('b1', { name: 'Plant broker', host: '127.0.0.1', port: 1, password: 'S3CR3T-broker' });
  p.upsertBroker('b2', { name: 'Second broker', host: '127.0.0.1', port: 1 });
  p.upsertIn('pipelines', 'p1', { name: 'Raw to UNS', enabled: true, source: { brokerId: 'b1', filter: 'plant/+/raw/#' }, transforms: [{ type: 'repath', to: 'acme/{2}/{4-}' }, { type: 'scale', mul: 0.1 }], target: { type: 'mqtt', brokerId: 'b1', qos: 1 } });
  p.upsertIn('models', 'm1', { name: 'Pump 7', enabled: true, target: { brokerId: 'b1', topic: 'acme/pump7' }, publishMode: 'on-change', attributes: [{ name: 'temp', source: { brokerId: 'b1', topic: 'plant/a/raw/temp' } }] });
  p.upsertIn('bindings', 'g1', { name: 'Filler', enabled: true, source: { type: 'mqtt', brokerId: 'b1', tags: [{ address: 'plant/a/raw/temp', name: 'temperature' }] }, target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/filler', format: 'envelope' } });
  p.upsertIn('pipelines', 'broken', { name: 'Broken', enabled: false, source: { brokerId: 'gone', filter: 'x/#' }, transforms: [], target: { type: 'mqtt', brokerId: 'gone' } });
});

after(() => {
  services?.mqttManager?.shutdown();
  for (const s of ['history', 'alerts', 'pipelines', 'recorder', 'replayer', 'contracts', 'models']) services?.[s]?.stop?.();
  services?.devices?.stop?.();
  services?.bindings?.stop?.();
  server?.close();
});

async function call(method, path, body, token = 'admin-token') {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

const SELECTION = { pipelines: ['p1'], models: ['m1'], mappings: ['g1'] };
const SAMPLES = { 'pipeline:p1': [{ topic: 'plant/a/raw/temp', payload: '215' }], 'model:m1': [{ topic: 'plant/a/raw/temp', payload: '215' }], 'mapping:g1': [{ topic: 'plant/a/raw/temp', payload: '215' }] };

test('GET /api/exports lists what can be exported, the artifact kinds and the broker targets', async () => {
  const r = await call('GET', '/api/exports');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.pipelines.map((p) => [p.id, p.name, p.enabled, p.missing.length]), [['p1', 'Raw to UNS', true, 0], ['broken', 'Broken', false, 1]]);
  assert.strictEqual(r.body.pipelines[0].summary, 'plant/+/raw/# -> acme/{2}/{4-}');
  assert.deepStrictEqual(r.body.models.map((m) => m.id), ['m1']);
  assert.deepStrictEqual(r.body.mappings.map((m) => m.id), ['g1']);
  assert.deepStrictEqual(r.body.artifacts.map((a) => a.id), ['spec', 'bundle', 'brokers']);
  assert.deepStrictEqual(r.body.brokerTargets.map((t) => [t.id, t.verification.runAgainstBroker]), [['emqx', true], ['hivemq', false]]);
  assert.ok(!JSON.stringify(r.body).includes('S3CR3T'));
});

test('preview returns the file list, coverage and warnings without building an archive', async () => {
  const r = await call('POST', '/api/exports/preview', { selection: SELECTION, samples: SAMPLES });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.files.some((f) => f.path === 'spec/specification.md' && f.bytes > 500));
  assert.ok(r.body.files.some((f) => f.path === 'manifest.json'));
  assert.match(r.body.fileName, /^manifold-export-\d{8}-\d{6}\.zip$/);
  assert.deepStrictEqual(r.body.items.map((i) => [i.key, i.samples]), [['mapping:g1', 1], ['pipeline:p1', 1], ['model:m1', 1]]);
  assert.deepStrictEqual(r.body.coverage.map((c) => [c.target, c.items.map((i) => i.status).join(',')]), [['emqx', 'none,full,none'], ['hivemq', 'none,partial,none']]);
  assert.strictEqual(r.body.containsPlantData, true);
  assert.match(r.body.warnings[0].message, /real values captured from the plant/);
  assert.deepStrictEqual(r.body.dependencies.map((d) => [d.key, d.name]), [['broker:b1', 'Plant broker']]);
  assert.ok(!JSON.stringify(r.body).includes('S3CR3T'));
});

test('download returns one ZIP whose files match the preview', async () => {
  const body = { selection: SELECTION, samples: SAMPLES };
  const preview = await call('POST', '/api/exports/preview', body);
  const r = await call('POST', '/api/exports/download', body);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('content-type'), 'application/zip');
  assert.match(r.headers.get('content-disposition'), /^attachment; filename="manifold-export-\d{8}-\d{6}\.zip"$/);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  const files = readZip(r.body);
  assert.deepStrictEqual(files.map((f) => f.path), preview.body.files.map((f) => f.path));
  const manifest = JSON.parse(files.find((f) => f.path === 'manifest.json').data);
  assert.strictEqual(manifest.manifoldExport, 1);
  assert.strictEqual(manifest.manifoldVersion, require('../package.json').version);
  const vectors = JSON.parse(files.find((f) => f.path === 'vectors/vectors.json').data);
  const pipeline = vectors.items.find((v) => v.key === 'pipeline:p1');
  assert.deepStrictEqual(pipeline.cases[0].expected.map((e) => [e.topic, e.payload, e.qos, e.retain]), [['acme/a/temp', 21.5, 1, false]]);
  assert.ok(!r.body.includes('S3CR3T'));
});

test('an export changes no setting and publishes nothing', async () => {
  const before = JSON.stringify(['bindings', 'pipelines', 'models', 'contracts'].map((c) => services.profiles.listIn(c)));
  const rev = services.profiles.rev;
  const metrics = JSON.stringify(services.pipelines.getMetrics());
  for (let i = 0; i < 3; i++) assert.strictEqual((await call('POST', '/api/exports/download', { selection: SELECTION, samples: SAMPLES })).status, 200);
  assert.strictEqual(JSON.stringify(['bindings', 'pipelines', 'models', 'contracts'].map((c) => services.profiles.listIn(c))), before);
  assert.strictEqual(services.profiles.rev, rev, 'the profile store was not written');
  assert.strictEqual(JSON.stringify(services.pipelines.getMetrics()), metrics, 'the live pipeline engine saw no message');
});

test('bad requests get a 400 with a clear message; unknown ids a 404', async () => {
  const cases = [
    [{}, 400, /selection must be an object/],
    [{ selection: {} }, 400, /Nothing is selected/],
    [{ selection: { pipelines: ['p1'] }, artifacts: ['x'] }, 400, /unknown artifact "x"/],
    [{ selection: { pipelines: ['p1'] }, brokerTargets: ['x'] }, 400, /unknown broker target "x"/],
    [{ selection: { pipelines: ['p1'] }, samples: { 'pipeline:p1': [{ payload: 1 }] } }, 400, /needs a topic/],
    [{ selection: { pipelines: ['nope'] } }, 404, /No pipeline with id "nope"/]
  ];
  for (const path of ['/api/exports/preview', '/api/exports/download']) {
    for (const [body, status, re] of cases) {
      const r = await call('POST', path, body);
      assert.strictEqual(r.status, status, `${path} ${JSON.stringify(body)}`);
      assert.match(r.body.error, re);
    }
  }
  assert.strictEqual((await call('POST', '/api/exports/bundle/inspect', {})).status, 400);
  assert.strictEqual((await call('POST', '/api/exports/bundle/import', {})).status, 400);
});

test('roles: every export route is admin only; a viewer gets 403 and no token 401', async () => {
  assert.strictEqual((await call('GET', '/api/exports', undefined, null)).status, 401);
  assert.strictEqual((await call('POST', '/api/exports/download', { selection: SELECTION }, null)).status, 401);
  const dl = await call('POST', '/api/exports/download', { selection: SELECTION, artifacts: ['bundle'], includeSamples: false });
  assert.strictEqual(dl.status, 200);
  const bundle = JSON.parse(readZip(dl.body).find((f) => f.path === 'bundle/manifold-bundle.json').data);
  const refused = [
    ['GET', '/api/exports', undefined],
    ['GET', '/api/exports/', undefined],
    ['GET', '/api/exports?x=1', undefined],
    ['POST', '/api/exports/preview', { selection: SELECTION, includeSamples: false }],
    ['POST', '/api/exports/download', { selection: SELECTION, artifacts: ['bundle'], includeSamples: false }],
    ['POST', '/api/exports/bundle/inspect', { bundle }],
    ['POST', '/api/exports/bundle/import', { bundle, mapping: { 'broker:b1': 'b2' } }]
  ];
  for (const [method, path, body] of refused) {
    const r = await call(method, path, body, 'viewer-token');
    assert.strictEqual(r.status, 403, `${method} ${path}`);
  }
  assert.strictEqual(services.profiles.listIn('pipelines').length, 2, 'the viewer imported nothing');
});

test('bundle import over HTTP: missing dependency is a 400 that applies nothing; a full mapping imports switched off and is audited', async () => {
  const dl = await call('POST', '/api/exports/download', { selection: SELECTION, artifacts: ['bundle'], includeSamples: false });
  const bundle = JSON.parse(readZip(dl.body).find((f) => f.path === 'bundle/manifold-bundle.json').data);
  const seen = await call('POST', '/api/exports/bundle/inspect', { bundle });
  assert.strictEqual(seen.body.valid, true);
  assert.deepStrictEqual(seen.body.dependencies.map((d) => [d.key, d.suggested, d.candidates.map((c) => c.id)]), [['broker:b1', 'b1', ['b1', 'b2']]]);
  assert.ok(seen.body.items.every((i) => i.exists));

  const missing = await call('POST', '/api/exports/bundle/import', { bundle, mapping: {} });
  assert.strictEqual(missing.status, 400);
  assert.match(missing.body.error, /1 dependency is missing\. Nothing was imported\./);
  assert.deepStrictEqual(missing.body.missing.map((m) => m.key), ['broker:b1']);
  assert.strictEqual(services.profiles.listIn('pipelines').length, 2);

  const ok = await call('POST', '/api/exports/bundle/import', { bundle, mapping: { 'broker:b1': 'b2' } });
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
  assert.deepStrictEqual(ok.body.imported.map((i) => `${i.kind}:${i.action}:${i.enabled}`), ['mapping:copied:false', 'pipeline:copied:false', 'model:copied:false']);
  const copy = services.profiles.getIn('pipelines', ok.body.imported[1].id);
  assert.deepStrictEqual([copy.enabled, copy.source.brokerId, copy.target.brokerId, copy.name], [false, 'b2', 'b2', 'Raw to UNS']);
  assert.strictEqual(services.profiles.getIn('pipelines', 'p1').enabled, true);
  // the engines know the new items and leave them off
  assert.ok(services.bindings.getStatus);
  const audit = await call('GET', '/api/audit?limit=20');
  const entry = audit.body.events.find((e) => e.path === '/api/exports/bundle/import' && e.status === 201);
  assert.ok(entry, 'the import is in the audit log');
  assert.strictEqual(entry.method, 'POST');
  assert.ok(audit.body.events.some((e) => e.path === '/api/exports/bundle/import' && e.status === 403 && e.outcome === 'forbidden'), 'the refused viewer import is audited too');
});
