const { test, after } = require('node:test');
const assert = require('node:assert');

const F = require('./support/exportFixture');
const exportArtifacts = require('../services/exportArtifacts');
const { ExportError } = exportArtifacts;

// Manifold bundle: export from one profile store, import into another with every dependency
// mapped to a connection of the target. Nothing is applied unless the whole bundle is valid, and
// every imported item arrives switched off.

after(() => F.shutdown());

const ctxOf = (profiles) => ({ profiles, mqttManager: F.captureManager({}), version: '9.9.9' });

async function exportBundle(profiles, selection) {
  const built = await exportArtifacts.buildExport({ selection, artifacts: ['bundle'], includeSamples: false }, ctxOf(profiles));
  return JSON.parse(built.files.find((f) => f.path === 'bundle/manifold-bundle.json').data);
}

function sourceStore() {
  const p = F.plantStore();
  p.upsertIn('historians', 'h1', { name: 'Plant history', type: 'timescaledb', host: 'pg.plant.example', password: 'S3CR3T-token' });
  p.upsertIn('devices', 'dev1', F.METER);
  p.upsertIn('pipelines', 'p2', { name: 'To historian', enabled: true, source: { brokerId: 'b1', filter: 'acme/#' }, transforms: [], target: { type: 'historian', historianId: 'h1' } });
  p.upsertIn('bindings', 'g2', { name: 'Meter', enabled: true, source: { type: 'device', deviceId: 'dev1', tags: 'all' }, target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/dallas/meter1', format: 'envelope', historian: { historianId: 'h1' } } });
  return p;
}

function targetStore() {
  const p = F.tempStore('tc-export-target-');
  p.upsertBroker('site-broker', { name: 'Site broker', host: 'h2', port: 1883 });
  p.upsertBroker('other-broker', { name: 'Other broker', host: 'h3', port: 1883 });
  p.upsertIn('historians', 'tsdb', { name: 'Timescale', type: 'timescaledb', host: 'pg' });
  p.upsertIn('historians', 'influx2', { name: 'Influx', type: 'influxdb', url: 'http://influx:8086' });
  p.upsertIn('devices', 'meter-7', { ...F.METER, name: 'Meter 7', host: '10.9.9.9' });
  return p;
}

const SELECTION = { pipelines: ['p1', 'p2'], models: ['m1'], mappings: ['g1', 'g2'] };
const MAPPING = { 'broker:b1': 'site-broker', 'historian:h1': 'tsdb', 'device:dev1': 'meter-7' };
const counts = (p) => Object.fromEntries(['bindings', 'pipelines', 'models', 'contracts'].map((c) => [c, p.listIn(c).length]));

test('round trip: export from one store, import into an empty one with every dependency mapped', async () => {
  const bundle = await exportBundle(sourceStore(), SELECTION);
  const target = targetStore();
  const ctx = ctxOf(target);

  const seen = exportArtifacts.inspectBundle(bundle, ctx);
  assert.strictEqual(seen.valid, true);
  assert.deepStrictEqual(seen.items.map((i) => `${i.kind}:${i.id}:${i.exists}`), ['mapping:g1:false', 'mapping:g2:false', 'pipeline:p1:false', 'pipeline:p2:false', 'model:m1:false', 'contract:c1:false']);
  assert.deepStrictEqual(seen.dependencies.map((d) => [d.key, d.name, d.candidates.map((c) => c.id), d.suggested]), [
    ['broker:b1', 'Plant broker', ['site-broker', 'other-broker'], null],
    ['device:dev1', 'Meter 1', ['meter-7'], null],
    ['historian:h1', 'Plant history', ['tsdb', 'influx2'], null]
  ]);
  assert.deepStrictEqual(seen.missing, []);
  assert.deepStrictEqual(counts(target), { bindings: 0, pipelines: 0, models: 0, contracts: 0 }, 'inspecting changes nothing');

  const result = exportArtifacts.importBundle(bundle, { mapping: MAPPING }, ctx);
  assert.deepStrictEqual(result.imported.map((i) => `${i.kind}:${i.id}:${i.action}:${i.enabled}`), ['mapping:g1:created:false', 'mapping:g2:created:false', 'pipeline:p1:created:false', 'pipeline:p2:created:false', 'model:m1:created:false', 'contract:c1:created:false']);
  assert.deepStrictEqual(counts(target), { bindings: 2, pipelines: 2, models: 1, contracts: 1 });

  // Safe state: everything is off, although every item was on in the source.
  for (const c of ['bindings', 'pipelines', 'models', 'contracts']) for (const o of target.listIn(c)) assert.strictEqual(o.enabled, false, `${c} ${o.id} is enabled`);
  // Dependencies point at the target's connections; nothing still names a source id.
  const p1 = target.getIn('pipelines', 'p1');
  assert.deepStrictEqual([p1.source.brokerId, p1.target.brokerId, p1.source.filter], ['site-broker', 'site-broker', 'plant/+/raw/#']);
  assert.deepStrictEqual(p1.transforms, [{ type: 'repath', to: 'acme/{2}/{4-}' }, { type: 'scale', mul: 0.1 }, { type: 'envelope' }]);
  assert.strictEqual(target.getIn('pipelines', 'p2').target.historianId, 'tsdb');
  const m1 = target.getIn('models', 'm1');
  assert.deepStrictEqual([m1.target.brokerId, ...m1.attributes.map((a) => a.source.brokerId)], ['site-broker', 'site-broker', 'site-broker']);
  assert.deepStrictEqual([m1.envelope, m1.staleMs, m1.target.topic], [true, 60000, 'acme/dallas/pump7']);
  const g2 = target.getIn('bindings', 'g2');
  assert.deepStrictEqual([g2.source.deviceId, g2.target.brokerId, g2.target.historian.historianId], ['meter-7', 'site-broker', 'tsdb']);
  assert.strictEqual(target.getIn('contracts', 'c1').brokerId, 'site-broker');
  const stored = JSON.stringify(['bindings', 'pipelines', 'models', 'contracts'].map((c) => target.listIn(c)));
  for (const id of ['"b1"', '"h1"', '"dev1"']) assert.ok(!stored.includes(id), `a source id ${id} survived the import`);
  assert.ok(!stored.includes('S3CR3T'));
});

test('a missing dependency applies nothing and names what is missing', async () => {
  const bundle = await exportBundle(sourceStore(), SELECTION);
  const target = targetStore();
  const ctx = ctxOf(target);
  const fails = (opts, check) => {
    assert.throws(() => exportArtifacts.importBundle(bundle, opts, ctx), (e) => e instanceof ExportError && e.status === 400 && check(e));
    assert.deepStrictEqual(counts(target), { bindings: 0, pipelines: 0, models: 0, contracts: 0 }, 'nothing was applied');
  };
  // no mapping at all
  fails({}, (e) => /3 dependencies are missing\. Nothing was imported\./.test(e.message) && e.missing.length === 3);
  // one left out
  fails({ mapping: { 'broker:b1': 'site-broker', 'device:dev1': 'meter-7' } }, (e) => e.missing.length === 1 && e.missing[0].key === 'historian:h1' && /historian "Plant history" is not mapped/.test(e.details[0]));
  // mapped to something that does not exist here, or to the wrong kind of thing
  fails({ mapping: { ...MAPPING, 'historian:h1': 'nope' } }, (e) => /mapped to "nope", which is not a historian of this instance/.test(e.details[0]));
  fails({ mapping: { ...MAPPING, 'broker:b1': 'tsdb' } }, (e) => /which is not a MQTT broker of this instance/.test(e.details[0]));
  // a mapping key the bundle does not have
  fails({ mapping: { ...MAPPING, 'broker:zzz': 'site-broker' } }, (e) => /not a dependency of this bundle/.test(e.message));
  fails({ mapping: MAPPING, existing: 'merge' }, (e) => /existing must be "copy" or "replace"/.test(e.message));
  fails({ mapping: 'x' }, (e) => /mapping must be an object/.test(e.message));
  // the target has no historian at all: inspect says so before any import is tried
  const bare = F.tempStore('tc-export-bare-');
  bare.upsertBroker('only', { name: 'Only broker', host: 'h' });
  const seen = exportArtifacts.inspectBundle(bundle, ctxOf(bare));
  assert.deepStrictEqual(seen.missing.map((m) => m.key), ['device:dev1', 'historian:h1']);
});

test('an item that is not valid on the target applies nothing', async () => {
  const bundle = await exportBundle(sourceStore(), SELECTION);
  bundle.config.pipelines[0].source.filter = 'plant/#/bad';
  bundle.config.models[0].attributes[0].source.topic = bundle.config.models[0].target.topic; // a loop
  const target = targetStore();
  assert.throws(
    () => exportArtifacts.importBundle(bundle, { mapping: MAPPING }, ctxOf(target)),
    (e) => e instanceof ExportError && /2 items are not valid on this instance\. Nothing was imported\./.test(e.message) && /pipeline "Raw to UNS": source filter/.test(e.details[0]) && /model "Pump 7".*own output topic/.test(e.details[1])
  );
  assert.deepStrictEqual(counts(target), { bindings: 0, pipelines: 0, models: 0, contracts: 0 });
  // A dependency mapped to a connection the item cannot use: the mapping's own validation refuses it.
  const clean = await exportBundle(sourceStore(), SELECTION);
  assert.throws(
    () => exportArtifacts.importBundle(clean, { mapping: { ...MAPPING, 'historian:h1': 'influx2' } }, ctxOf(target)),
    (e) => e instanceof ExportError && /1 item is not valid/.test(e.message) && /mapping "Meter": InfluxDB cannot be a direct historian target/.test(e.details[0])
  );
  assert.deepStrictEqual(counts(target), { bindings: 0, pipelines: 0, models: 0, contracts: 0 });
});

test('a malformed bundle is rejected by the settings-import validation', async () => {
  const good = await exportBundle(sourceStore(), { pipelines: ['p1'] });
  const target = targetStore();
  const ctx = ctxOf(target);
  const cases = [
    [{}, /not a Manifold bundle/],
    [{ manifoldBundle: 1 }, /no config section/],
    [{ ...good, config: { ...good.config, brokers: [{ id: 'x' }] } }, /a bundle holds only bindings, pipelines, models, contracts/],
    [{ ...good, config: { ...good.config, historians: [{ id: 'x', token: 't' }] } }, /a bundle holds only/],
    [{ ...good, config: { ...good.config, pipelines: [{ id: '../x' }] } }, /id must match/],
    [{ ...good, config: { ...good.config, pipelines: [{ id: 'a' }, { id: 'a' }] } }, /duplicate id/],
    [{ ...good, config: { ...good.config, pipelines: [JSON.parse('{"id":"a","__proto__":{"x":1}}')] } }, /forbidden|__proto__/],
    [{ ...good, config: { manifoldConfig: 1 } }, /holds no items/],
    [{ ...good, dependencies: 'x' }, /dependencies: must be an array/]
  ];
  for (const [bundle, re] of cases) {
    const seen = exportArtifacts.inspectBundle(bundle, ctx);
    assert.strictEqual(seen.valid, false, JSON.stringify(bundle).slice(0, 80));
    assert.match(seen.errors.join(' | '), re);
    assert.throws(() => exportArtifacts.importBundle(bundle, { mapping: MAPPING }, ctx), (e) => e instanceof ExportError && e.status === 400 && re.test(e.details.join(' | ')));
  }
  assert.deepStrictEqual(counts(target), { bindings: 0, pipelines: 0, models: 0, contracts: 0 });
  // The dependency list in the file is only used for names: a bundle that hides a dependency still needs it mapped.
  const hidden = { ...good, dependencies: [] };
  assert.throws(() => exportArtifacts.importBundle(hidden, { mapping: {} }, ctx), (e) => e.missing?.[0]?.key === 'broker:b1');
});

test('existing ids: copy keeps the stored item, replace overwrites it and keeps its secrets', async () => {
  const source = sourceStore();
  const bundle = await exportBundle(source, { pipelines: ['p1'] });
  const target = targetStore();
  const ctx = ctxOf(target);
  target.upsertIn('pipelines', 'p1', { name: 'Local p1', enabled: true, source: { brokerId: 'other-broker', filter: 'x/#' }, transforms: [{ type: 'set', values: { token: 'local-token' } }], target: { type: 'mqtt', brokerId: 'other-broker' } });
  target.upsertIn('contracts', 'c1', { name: 'Local c1', brokerId: 'other-broker', filter: 'x/#', schema: { type: 'object' }, enabled: true });
  assert.strictEqual(exportArtifacts.inspectBundle(bundle, ctx).items.find((i) => i.id === 'p1').exists, true);

  // copy (the default): the stored pipeline is untouched, the imported one gets a new id
  const copied = exportArtifacts.importBundle(bundle, { mapping: { 'broker:b1': 'site-broker' } }, ctx);
  const copy = copied.imported.find((i) => i.kind === 'pipeline');
  assert.strictEqual(copy.action, 'copied');
  assert.notStrictEqual(copy.id, 'p1');
  assert.strictEqual(target.getIn('pipelines', 'p1').name, 'Local p1');
  assert.strictEqual(target.getIn('pipelines', 'p1').enabled, true, 'the stored item keeps running');
  assert.deepStrictEqual([target.getIn('pipelines', copy.id).name, target.getIn('pipelines', copy.id).enabled], ['Raw to UNS', false]);
  assert.strictEqual(target.listIn('contracts').length, 2);

  // replace: same id, new content, switched off
  const replaced = exportArtifacts.importBundle(bundle, { mapping: { 'broker:b1': 'site-broker' }, existing: 'replace' }, ctx);
  assert.deepStrictEqual(replaced.imported.map((i) => `${i.kind}:${i.id}:${i.action}`), ['pipeline:p1:replaced', 'contract:c1:replaced']);
  const p1 = target.getIn('pipelines', 'p1');
  assert.deepStrictEqual([p1.name, p1.enabled, p1.source.brokerId], ['Raw to UNS', false, 'site-broker']);
});

test('a bundle imports into the store it came from as copies', async () => {
  const source = sourceStore();
  const bundle = await exportBundle(source, SELECTION);
  const ctx = ctxOf(source);
  const seen = exportArtifacts.inspectBundle(bundle, ctx);
  assert.deepStrictEqual(seen.dependencies.map((d) => d.suggested), ['b1', 'dev1', 'h1'], 'the same ids are suggested');
  const before = counts(source);
  const result = exportArtifacts.importBundle(bundle, { mapping: { 'broker:b1': 'b1', 'historian:h1': 'h1', 'device:dev1': 'dev1' } }, ctx);
  assert.ok(result.imported.every((i) => i.action === 'copied'));
  assert.deepStrictEqual(counts(source), { bindings: before.bindings * 2, pipelines: before.pipelines * 2, models: before.models * 2, contracts: before.contracts * 2 });
  assert.strictEqual(source.getIn('pipelines', 'p1').enabled, true);
});
