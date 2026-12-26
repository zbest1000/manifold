const { test, after } = require('node:test');
const assert = require('node:assert');

const F = require('./support/exportFixture');
const exportArtifacts = require('../services/exportArtifacts');
const { readZip } = require('../services/exportArtifacts/zip');

// No secret may reach any file of an export: not from the selected items, not from the
// connections they point at, not from captured or supplied sample payloads.

after(() => F.shutdown());

const SECRETS = {
  brokerPassword: 'S3CR3T-broker-pass',
  brokerUrlPassword: 'S3CR3T-broker-url',
  brokerCert: 'S3CR3T-client-cert-pem',
  historianToken: 'S3CR3T-influx-token',
  historianUrl: 'S3CR3T-hist-url-pass',
  devicePassword: 'S3CR3T-device-pw',
  deviceCommunity: 'S3CR3T-snmp-community',
  profileKey: 'S3CR3T-profile-apikey',
  opcuaPassword: 'S3CR3T-opcua-pass',
  pipelineToken: 'S3CR3T-pipeline-token',
  pipelineWebhook: 'S3CR3T-webhook-path',
  modelSecret: 'S3CR3T-model-secret',
  bindingPass: 'S3CR3T-binding-pass',
  contractKey: 'S3CR3T-contract-key',
  capturedPassword: 'S3CR3T-captured-password',
  capturedToken: 'S3CR3T-captured-token',
  capturedUrl: 'S3CR3T-captured-url',
  suppliedSecret: 'S3CR3T-supplied-secret',
  alertWebhook: 'S3CR3T-alert-webhook'
};

function secretStore() {
  const p = F.tempStore('tc-export-secrets-');
  p.upsertBroker('b1', { name: 'Plant broker', host: 'broker.internal.example', port: 8883, username: 'manifold', password: SECRETS.brokerPassword, url: `mqtts://u:${SECRETS.brokerUrlPassword}@broker.internal.example`, cert: SECRETS.brokerCert });
  p.upsertIn('historians', 'h1', { name: 'Influx', type: 'influxdb', url: `http://u:${SECRETS.historianUrl}@influx.internal.example:8086`, token: SECRETS.historianToken });
  p.upsertIn('devices', 'dev1', { ...F.METER, auth: { password: SECRETS.devicePassword }, community: SECRETS.deviceCommunity });
  p.upsertIn('deviceProfiles', 'dp1', { name: 'Meter profile', protocol: 'modbus-tcp', apiKey: SECRETS.profileKey, tags: F.METER.tags });
  p.upsertOpcua('ua1', { name: 'Line PLC', endpointUrl: 'opc.tcp://plc.internal.example:4840', password: SECRETS.opcuaPassword });
  p.upsertAlertRule('a1', { type: 'branch-silent', brokerId: 'b1', webhookUrl: `https://hooks.example/${SECRETS.alertWebhook}` });
  p.upsertIn('pipelines', 'p1', {
    name: 'Raw to UNS', enabled: true, source: { brokerId: 'b1', filter: 'plant/+/raw/#' },
    transforms: [{ type: 'repath', to: 'acme/{2}/{4-}' }, { type: 'set', values: { site: 'dallas', token: SECRETS.pipelineToken, webhookUrl: `https://hooks.example/${SECRETS.pipelineWebhook}` } }],
    target: { type: 'mqtt', brokerId: 'b1' }
  });
  p.upsertIn('pipelines', 'p2', { name: 'To historian', enabled: true, source: { brokerId: 'b1', filter: 'plant/#' }, transforms: [], target: { type: 'historian', historianId: 'h1' } });
  p.upsertIn('models', 'm1', { name: 'Pump 7', enabled: true, target: { brokerId: 'b1', topic: 'acme/pump7' }, publishMode: 'on-change', apiSecret: SECRETS.modelSecret, attributes: [{ name: 'temp', source: { brokerId: 'b1', topic: 'plant/a/raw/temp' } }, { name: 'login', source: { brokerId: 'b1', topic: 'plant/a/raw/login' } }] });
  p.upsertIn('bindings', 'g1', {
    name: 'Filler', enabled: true, source: { type: 'mqtt', brokerId: 'b1', tags: [{ address: 'plant/a/raw/temp', name: 'temperature' }, { address: 'plant/a/raw/login', name: 'login' }], credentials: { user: 'u', pass: SECRETS.bindingPass } },
    target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/filler', format: 'envelope', historian: { historianId: 'h1' } }
  });
  p.upsertIn('bindings', 'g2', { name: 'Meter', enabled: true, source: { type: 'device', deviceId: 'dev1', tags: 'all' }, target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/meter', format: 'envelope' } });
  p.upsertIn('contracts', 'c1', { name: 'UNS', brokerId: 'b1', filter: 'acme/#', schema: { type: 'object' }, apiKey: SECRETS.contractKey, enabled: true });
  return p;
}

const CAPTURED = {
  b1: [
    { topic: 'plant/a/raw/temp', payload: '215' },
    // A device that publishes its own credentials: nested, inside an array, and in a URL.
    { topic: 'plant/a/raw/login', payload: JSON.stringify({ user: 'op', password: SECRETS.capturedPassword, session: { token: SECRETS.capturedToken }, list: [{ apiKey: SECRETS.capturedToken }], endpoint: `https://op:${SECRETS.capturedUrl}@api.example/x` }) }
  ]
};

test('no secret reaches any file of an export with every artifact, target and sample kind', async () => {
  const profiles = secretStore();
  const ctx = { profiles, mqttManager: F.captureManager(CAPTURED), version: '9.9.9' };
  const selection = { pipelines: ['p1', 'p2'], models: ['m1'], mappings: ['g1', 'g2'] };
  const captured = await exportArtifacts.buildArchive({ selection }, ctx);
  const supplied = await exportArtifacts.buildArchive(
    {
      selection,
      samples: {
        'pipeline:p1': [{ topic: 'plant/a/raw/x', payload: { v: 1, secret: SECRETS.suppliedSecret, nested: { authorization: `Bearer ${SECRETS.suppliedSecret}` } } }],
        'mapping:g2': [{ address: 'temp', value: { reading: 1, password: SECRETS.suppliedSecret } }]
      }
    },
    ctx
  );
  for (const [label, archive] of [['captured', captured], ['supplied', supplied]]) {
    assert.ok(!archive.buffer.includes('S3CR3T'), `${label}: the archive bytes hold a secret marker`);
    const files = readZip(archive.buffer);
    assert.ok(files.length >= 12, `${files.length} files`);
    for (const f of files) {
      const text = f.data.toString('utf8');
      for (const [name, value] of Object.entries(SECRETS)) assert.ok(!text.includes(value), `${label}: ${f.path} leaks ${name}`);
      assert.ok(!text.includes('S3CR3T'), `${label}: ${f.path} holds a secret marker`);
      // no addresses of connections either
      for (const host of ['broker.internal.example', 'influx.internal.example', 'plc.internal.example', '10.0.0.5']) assert.ok(!text.includes(host), `${label}: ${f.path} holds the address ${host}`);
    }
  }
  // The preview (which the UI and the MCP tool show) is as clean as the archive.
  const preview = (await exportArtifacts.buildExport({ selection }, ctx)).preview;
  assert.ok(!JSON.stringify(preview).includes('S3CR3T'));
});

test('redacted fields are reported, samples stay consistent, and a redacted pipeline gets no broker rule', async () => {
  const profiles = secretStore();
  const ctx = { profiles, mqttManager: F.captureManager(CAPTURED), version: '9.9.9' };
  const built = await exportArtifacts.buildExport({ selection: { pipelines: ['p1'], models: ['m1'] } }, ctx);
  // The warning names the blanked fields (paths, never values).
  const warn = built.preview.warnings.find((w) => w.item === 'pipeline:p1' && /blanked/.test(w.message));
  assert.ok(warn, 'a warning says fields were blanked');
  assert.match(warn.message, /transforms\[1\]\.values\.token, transforms\[1\]\.values\.webhookUrl/);
  // A rule built from the redacted pipeline would set token: null where Manifold sets the real token: refused.
  for (const c of built.preview.coverage) {
    const i = c.items.find((x) => x.item === 'pipeline:p1');
    assert.strictEqual(i.status, 'none', c.target);
    assert.match(i.reasons[0], /secret redaction blanked 2 field/);
  }
  assert.ok(built.files.every((f) => !/^brokers\/(emqx|hivemq)\/raw-to-uns/.test(f.path)));
  // Captured payload: credential-like fields are blanked BEFORE the engine runs, so input and expected agree.
  const vectors = JSON.parse(built.files.find((f) => f.path === 'vectors/vectors.json').data);
  const model = vectors.items.find((v) => v.key === 'model:m1');
  const login = model.cases.find((c) => c.input.topic === 'plant/a/raw/login');
  assert.strictEqual(login.input.redacted, true);
  assert.deepStrictEqual(login.input.payload, { user: 'op', password: null, session: { token: null }, list: [{ apiKey: null }], endpoint: 'https://op:***@api.example/x' });
  assert.deepStrictEqual(login.expected[0].payload.login, login.input.payload, 'the output is computed from the blanked input');
  assert.strictEqual(model.cases.find((c) => c.input.topic === 'plant/a/raw/temp').input.redacted, undefined);
});

test('the bundle carries the items without secrets and the dependencies without addresses or credentials', async () => {
  const profiles = secretStore();
  const ctx = { profiles, mqttManager: F.captureManager(CAPTURED), version: '9.9.9' };
  const built = await exportArtifacts.buildExport({ selection: { pipelines: ['p1', 'p2'], models: ['m1'], mappings: ['g1', 'g2'] }, artifacts: ['bundle'], includeSamples: false }, ctx);
  const bundle = JSON.parse(built.files.find((f) => f.path === 'bundle/manifold-bundle.json').data);
  assert.strictEqual(bundle.config.pipelines[0].transforms[1].values.token, null);
  assert.strictEqual(bundle.config.pipelines[0].transforms[1].values.site, 'dallas');
  assert.strictEqual(bundle.config.bindings.find((b) => b.id === 'g1').source.credentials, null);
  assert.strictEqual(bundle.config.contracts[0].apiKey, null);
  assert.deepStrictEqual(Object.keys(bundle.config).sort(), ['bindings', 'contracts', 'manifoldConfig', 'models', 'pipelines'], 'no brokers, historians, devices or alert rules');
  assert.deepStrictEqual(bundle.dependencies.map((d) => [d.key, d.name, d.type || null]), [['broker:b1', 'Plant broker', null], ['device:dev1', 'Meter 1', 'modbus-tcp'], ['historian:h1', 'Influx', 'influxdb']]);
  for (const d of bundle.dependencies) assert.deepStrictEqual(Object.keys(d).filter((k) => !['key', 'kind', 'label', 'id', 'name', 'type', 'usedBy'].includes(k)), [], 'a dependency holds a name and what it is used for, nothing else');
  const users = bundle.dependencies.find((d) => d.key === 'historian:h1').usedBy.map((u) => `${u.kind}:${u.id}:${u.role}`);
  assert.deepStrictEqual(users, ['mapping:g1:target', 'pipeline:p2:target']);
});
