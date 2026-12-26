const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const F = require('./support/exportFixture');
const exportArtifacts = require('../services/exportArtifacts');
const { createZip, readZip, crc32 } = require('../services/exportArtifacts/zip');
const { buildItems, describeTransforms, templateToFilter, ExportError } = require('../services/exportArtifacts/items');
const { buildVectors } = require('../services/exportArtifacts/vectors');
const { csvCell } = require('../services/exportArtifacts/specPack');
const emqx = require('../services/exportArtifacts/brokerRules/emqx');
const hivemq = require('../services/exportArtifacts/brokerRules/hivemq');
const brokerRules = require('../services/exportArtifacts/brokerRules');
const { applyTransforms } = require('../services/pipelineEngine');

// Export artifacts: the ZIP writer, the item description, the test vectors (produced by the real
// engines), the spec pack and the two broker targets.

after(() => F.shutdown());

const GOLDEN = path.join(__dirname, 'fixtures', 'export');
const ctxOf = (profiles, captured = F.CAPTURED) => ({ profiles, mqttManager: F.captureManager(captured), version: '9.9.9', now: () => new Date('2026-01-02T03:04:05.000Z') });
const fileOf = (built, p) => {
  const f = built.files.find((x) => x.path === p);
  assert.ok(f, `export has no ${p}`);
  return f.data;
};

// ---- zip ------------------------------------------------------------------------------

test('zip: archive round trip, CRC, compression and name safety', () => {
  assert.strictEqual(crc32(Buffer.from('123456789')), 0xcbf43926); // the standard CRC-32 check value
  const big = 'tag,value\n'.repeat(5000);
  const files = [{ path: 'README.md', data: '# hi\n' }, { path: 'spec/tags.csv', data: big }, { path: 'bin/x.bin', data: Buffer.from([0, 255, 1, 254]) }, { path: 'empty.txt', data: '' }];
  const zip = createZip(files, { date: new Date('2026-01-02T03:04:05Z') });
  assert.ok(zip.length < big.length / 10, 'repetitive text is deflated');
  const back = readZip(zip);
  assert.deepStrictEqual(back.map((f) => f.path), files.map((f) => f.path));
  assert.strictEqual(back[1].data.toString(), big);
  assert.deepStrictEqual([...back[2].data], [0, 255, 1, 254]);
  assert.strictEqual(back[3].data.length, 0);
  // Same input, same bytes: the archive does not depend on the time of the build.
  assert.ok(zip.equals(createZip(files, { date: new Date('2026-01-02T03:04:05Z') })));
  // The local header of the second entry holds a raw deflate stream any inflater reads.
  const name = Buffer.from('spec/tags.csv');
  const at = zip.indexOf(name) + name.length;
  assert.strictEqual(zlib.inflateRawSync(zip.subarray(at, at + zip.readUInt32LE(zip.indexOf(name) - 30 + 18))).toString(), big);
  for (const bad of ['../x', '/abs', 'a/../b', 'a\\b', 'a b', '', 'a//b']) assert.throws(() => createZip([{ path: bad, data: 'x' }]), /unsafe entry name/, bad);
  assert.throws(() => createZip([{ path: 'a', data: '1' }, { path: 'a', data: '2' }]), /duplicate/);
  const corrupt = Buffer.from(zip);
  corrupt[40] ^= 0xff;
  assert.throws(() => readZip(corrupt));
  assert.throws(() => readZip(Buffer.from('not a zip at all, definitely')), /end record/);
});

// ---- items ------------------------------------------------------------------------------

test('items: selection is validated with clear errors', () => {
  const ctx = ctxOf(F.plantStore());
  const bad = (selection, re, status = 400) =>
    assert.throws(() => buildItems(selection, ctx), (e) => e instanceof ExportError && e.status === status && re.test(e.message), JSON.stringify(selection));
  bad(null, /selection must be an object/);
  bad({}, /Nothing is selected/);
  bad({ pipelines: [] }, /Nothing is selected/);
  bad({ routes: ['p1'] }, /unknown key "routes"/);
  bad({ pipelines: 'p1' }, /must be an array/);
  bad({ pipelines: [7] }, /not a non-empty string/);
  bad({ pipelines: ['nope'] }, /No pipeline with id "nope"/, 404);
  bad({ pipelines: Array.from({ length: 201 }, (_, i) => `x${i}`) }, /at most 200/);
  const items = buildItems({ pipelines: ['p1', 'p1'], models: ['m1'], mappings: ['g1'] }, ctx);
  assert.deepStrictEqual(items.map((i) => i.key), ['mapping:g1', 'pipeline:p1', 'model:m1'], 'duplicates collapse');
});

test('items: the rule of a pipeline is stated in words, step by step', () => {
  const [item] = buildItems({ pipelines: ['p1'] }, ctxOf(F.plantStore()));
  assert.match(item.rules[0], /Every message on broker "Plant broker" whose topic matches the filter `plant\/\+\/raw\/#`/);
  assert.match(item.rules[1], /Step 1 \(repath\)\. The output topic is `acme\/\{2\}\/\{4-\}`/);
  assert.match(item.rules[2], /Step 2 \(scale\)\. The value is multiplied by 0\.1/);
  assert.match(item.rules[4], /QoS 1, retained/);
  assert.deepStrictEqual(item.outputs.map((o) => [o.address, o.qos, o.retain, o.format]), [['acme/{level2}/{levels4plus}', 1, true, 'envelope']]);
  assert.strictEqual(item.outputs[0].filter, 'acme/+/#');
  assert.strictEqual(templateToFilter('a/{topic}'), 'a/#');
  assert.deepStrictEqual(item.deps, [{ key: 'broker:b1', kind: 'broker', id: 'b1', field: 'source.brokerId, target.brokerId', role: 'source and target' }]);
  // every transform type has a sentence
  const all = describeTransforms([{ type: 'repath', to: 'a' }, { type: 'pick', fields: ['a'] }, { type: 'rename', map: { a: 'b' } }, { type: 'set', values: { u: 1 } }, { type: 'scale', field: 'x', mul: 2, add: 1 }, { type: 'numeric' }, { type: 'sparkplugFlatten' }, { type: 'envelope' }]);
  assert.ok(all.every((s) => s.text.length > 20));
});

test('items: a mapping lists every published topic with unit, scale and source', () => {
  const profiles = F.plantStore();
  profiles.upsertIn('devices', 'dev1', F.METER);
  profiles.upsertIn('bindings', 'g2', { name: 'Meter', enabled: false, source: { type: 'device', deviceId: 'dev1', tags: 'all' }, target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/dallas/meter1', format: 'envelope' } });
  const items = buildItems({ mappings: ['g1', 'g2'] }, ctxOf(profiles));
  const filler = items[0];
  assert.deepStrictEqual(filler.outputs.map((o) => o.address), ['acme/dallas/line4/filler/_status', 'acme/dallas/line4/filler/_meta', 'acme/dallas/line4/filler/temperature', 'acme/dallas/line4/filler/rpm']);
  const row = filler.tags.find((t) => t.outputTopic.endsWith('/temperature'));
  assert.strictEqual(row.unit, 'degC');
  assert.strictEqual(row.scale, 0.1);
  assert.strictEqual(row.source, 'mqtt plant/a/raw/temp');
  const meter = items[1];
  assert.strictEqual(meter.enabled, false);
  assert.deepStrictEqual(meter.deps.map((d) => d.key).sort(), ['broker:b1', 'device:dev1']);
  const temp = meter.tags.find((t) => t.outputTopic === 'acme/dallas/meter1/temp');
  assert.deepStrictEqual([temp.dataType, temp.unit, temp.rangeMin, temp.rangeMax, temp.description, temp.source], ['float32', 'degC', 0, 200, 'Supply temperature', 'device dev1 temp']);
});

// ---- vectors ------------------------------------------------------------------------------

test('vectors: a pipeline case is exactly what applyTransforms and the engine publish', async () => {
  const profiles = F.plantStore();
  const ctx = ctxOf(profiles);
  const items = buildItems({ pipelines: ['p1'] }, ctx);
  const v = await buildVectors(items, ctx, {});
  const cases = v.items[0].cases;
  assert.strictEqual(v.items[0].mode, 'independent');
  assert.deepStrictEqual(cases.map((c) => c.input.topic), ['plant/a/raw/temp', 'plant/a/raw/motor', 'plant/b/raw/temp'], 'captured, oldest first');
  assert.ok(cases.every((c) => c.input.source === 'captured'));
  const first = cases[0];
  assert.deepStrictEqual(first.input.payload, 215);
  assert.strictEqual(first.input.payloadEncoding, 'json');
  assert.strictEqual(first.expected.length, 1);
  const e = first.expected[0];
  assert.deepStrictEqual([e.kind, e.broker, e.topic, e.qos, e.retain, e.payloadEncoding], ['mqtt', 'broker:b1', 'acme/a/temp', 1, true, 'json']);
  assert.deepStrictEqual(e.payload, { v: 21.5, t: first.input.timestamp, q: 192 });
  assert.strictEqual(e.payloadText, JSON.stringify(e.payload));
  assert.deepStrictEqual(e.arrivalTime, ['/t'], 't is the arrival time of the input');
  // The same answer straight from the engine function, on the same decoded message.
  const msg = F.realManager().buildMessage('b1', { topic: 'plant/a/raw/temp', buffer: Buffer.from('215'), qos: 0, retain: false, ts: first.input.timestamp }, { count: false });
  const direct = applyTransforms(profiles.getIn('pipelines', 'p1').transforms, msg);
  assert.deepStrictEqual({ topic: e.topic, payload: e.payload }, direct);
});

test('vectors: supplied samples replace captured ones; drops and the loop guard are explained', async () => {
  const profiles = F.plantStore();
  profiles.upsertIn('pipelines', 'p2', { name: 'Numbers', enabled: false, source: { brokerId: 'b1', filter: 'in/#' }, transforms: [{ type: 'numeric' }, { type: 'repath', to: '{2}/{1}' }], target: { type: 'mqtt', brokerId: 'b1' } });
  const ctx = ctxOf(profiles);
  const items = buildItems({ pipelines: ['p2'] }, ctx);
  const samples = [{ topic: 'in/a', payload: '5' }, { topic: 'in/a', payload: 'abc' }, { topic: 'other/x', payload: '5' }, { topic: 'in/in', payload: '7' }, { topic: 'in/b', payload: 'AP8=', payloadEncoding: 'base64' }];
  const v = await buildVectors(items, ctx, { samples: { 'pipeline:p2': samples } });
  const c = v.items[0].cases;
  assert.strictEqual(c.length, 5);
  assert.ok(c.every((x) => x.input.source === 'supplied'));
  assert.deepStrictEqual(c[0].expected.map((e) => [e.topic, e.payload, e.qos, e.retain]), [['a/in', 5, 0, false]], 'a switched-off item still gets vectors');
  assert.deepStrictEqual(c[1].expected, []);
  assert.match(c[1].note, /dropped/);
  assert.match(c[2].note, /does not match the source filter/);
  assert.match(c[3].note, /loop blocked/);
  assert.strictEqual(c[4].input.payloadEncoding, 'base64');
  assert.strictEqual(c[4].input.payload, 'AP8=');
  // bad sample shapes are 400s
  for (const [bad, re] of [[[{ payload: '1' }], /needs a topic/], [[{ topic: 'a/#', payload: '1' }], /is a filter/], [[{ topic: 'a', payload: '!!', payloadEncoding: 'base64' }], /base64/], ['x', /must be an array/]]) {
    await assert.rejects(buildVectors(items, ctx, { samples: { 'pipeline:p2': bad } }), (err) => err instanceof ExportError && re.test(err.message));
  }
  await assert.rejects(buildVectors(items, ctx, { samples: { 'pipeline:zzz': [] } }), /not a selected item/);
});

test('vectors: a model is a sequence from an empty state, with wall-clock fields marked volatile', async () => {
  const ctx = ctxOf(F.plantStore());
  const items = buildItems({ models: ['m1'] }, ctx);
  const v = await buildVectors(items, ctx, {});
  const it = v.items[0];
  assert.strictEqual(it.mode, 'sequence');
  assert.deepStrictEqual(it.cases.map((c) => c.input.topic), ['plant/a/raw/temp', 'plant/a/raw/motor']);
  const p1 = it.cases[0].expected[0];
  assert.deepStrictEqual([p1.topic, p1.qos, p1.retain], ['acme/dallas/pump7', 0, true]);
  assert.strictEqual(p1.payload.temp.v, 215);
  assert.deepStrictEqual(p1.payload.rpm, { v: null, t: null, q: 0 }, 'an attribute without a value yet');
  assert.deepStrictEqual(p1.volatile, ['/_ts', '/temp/t', '/rpm/t']);
  const p2 = it.cases[1].expected[0];
  assert.deepStrictEqual([p2.payload.temp.v, p2.payload.rpm.v, p2.payload.rpm.q], [215, 1480, 192], 'the second output holds both values');
});

test('vectors: a mapping reports by exception; startup documents and tag samples are covered', async () => {
  const profiles = F.plantStore();
  profiles.upsertIn('devices', 'dev1', F.METER);
  profiles.upsertIn('bindings', 'g2', { name: 'Meter', enabled: true, source: { type: 'device', deviceId: 'dev1', tags: 'all' }, target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/dallas/meter1', format: 'envelope', layout: 'object-per-asset' } });
  profiles.upsertIn('bindings', 'g3', { name: 'Meter SpB', enabled: true, source: { type: 'device', deviceId: 'dev1', tags: 'all' }, target: { mode: 'sparkplug', brokerId: 'b1', group: 'Acme', edge: 'Dallas' } });
  const ctx = ctxOf(profiles);
  const items = buildItems({ mappings: ['g1', 'g2', 'g3'] }, ctx);
  const tags = [{ address: 'temp', value: 21.5, timestamp: 1767268800000 }, { address: 'count', value: 7, timestamp: 1767268801000 }, { address: 'temp', value: 21.5, timestamp: 1767268802000 }, { address: 'temp', value: 22, timestamp: 1767268803000 }];
  const v = await buildVectors(items, ctx, { samples: { 'mapping:g2': tags, 'mapping:g3': tags } });
  const [filler, meter, spb] = v.items;
  // MQTT source, captured: scale 0.1 and unit from the tag entry; a field of a JSON payload.
  assert.deepStrictEqual(filler.startup.map((s) => [s.topic, s.retain, s.qos]), [['acme/dallas/line4/filler/_meta', true, 1], ['acme/dallas/line4/filler/_status', true, 1]]);
  assert.deepStrictEqual(filler.startup[0].volatile, ['/updatedAt']);
  assert.deepStrictEqual(filler.cases.map((c) => [c.expected[0].topic, c.expected[0].payload.v, c.expected[0].payload.u]), [['acme/dallas/line4/filler/temperature', 21.5, 'degC'], ['acme/dallas/line4/filler/rpm', 1480, undefined]]);
  // Device source, supplied tag samples, object layout: the repeated 21.5 publishes nothing.
  assert.deepStrictEqual(meter.cases.map((c) => c.expected.length), [1, 1, 0, 1]);
  assert.deepStrictEqual(meter.cases[0].input, { kind: 'tag', sourceType: 'device', device: 'device:dev1', address: 'temp', value: 21.5, quality: 192, timestamp: 1767268800000, source: 'supplied' });
  assert.deepStrictEqual(meter.cases[1].expected[0].payload, { t: 1767268801000, values: { temp: { v: 21.5, q: 192, u: 'degC' }, count: { v: 7, q: 192 } } });
  assert.match(meter.cases[2].note, /report by exception/);
  // Sparkplug target: decoded metrics plus the protobuf in base64.
  const d = spb.cases[0].expected[0];
  assert.deepStrictEqual([d.kind, d.topic, d.payloadEncoding], ['sparkplug', 'spBv1.0/Acme/DDATA/Dallas/Meter_SpB', 'base64']);
  assert.deepStrictEqual(d.metrics.map((m) => [m.name, m.value]), [['temp', 21.5]]);
  assert.ok(Buffer.from(d.payload, 'base64').length > 10);
});

test('vectors: no captured input is a warning, not an empty success', async () => {
  const ctx = ctxOf(F.plantStore(), {});
  const built = await exportArtifacts.buildExport({ selection: { pipelines: ['p1'] } }, ctx);
  assert.ok(built.preview.warnings.some((w) => /No sample input is available for pipeline "Raw to UNS"/.test(w.message)));
  assert.strictEqual(built.preview.containsPlantData, false);
  assert.strictEqual(built.preview.includesSamples, true);
});

// ---- the whole export ---------------------------------------------------------------------

test('export: request validation', async () => {
  const ctx = ctxOf(F.plantStore());
  const bad = (body, re) => assert.rejects(exportArtifacts.buildExport(body, ctx), (e) => e instanceof ExportError && e.status === 400 && re.test(e.message), JSON.stringify(body));
  await bad(null, /must be a JSON object/);
  await bad({ selection: { pipelines: ['p1'] }, extra: 1 }, /unknown field "extra"/);
  await bad({ selection: { pipelines: ['p1'] }, artifacts: [] }, /non-empty array/);
  await bad({ selection: { pipelines: ['p1'] }, artifacts: ['pdf'] }, /unknown artifact "pdf"/);
  await bad({ selection: { pipelines: ['p1'] }, brokerTargets: ['mosquitto'] }, /unknown broker target "mosquitto" \(supported: emqx, hivemq\)/);
  await bad({ selection: { pipelines: ['p1'] }, includeSamples: 'no' }, /includeSamples must be true or false/);
  await bad({ selection: { pipelines: ['p1'] }, includeSamples: false, samples: {} }, /includeSamples is false/);
  await bad({ selection: { pipelines: ['p1'] }, maxSamples: 0 }, /maxSamples/);
  await bad({ selection: { pipelines: ['p1'] }, maxSamples: 201 }, /maxSamples/);
});

test('export: file set follows the chosen artifacts; leaving samples out removes every plant value', async () => {
  const ctx = ctxOf(F.plantStore());
  const selection = { pipelines: ['p1'], models: ['m1'], mappings: ['g1'] };
  const all = await exportArtifacts.buildExport({ selection }, ctx);
  const paths = all.files.map((f) => f.path);
  for (const p of ['README.md', 'manifest.json', 'spec/specification.md', 'spec/topic-tree.txt', 'spec/tags.csv', 'spec/asyncapi.json', 'vectors/README.md', 'vectors/vectors.json', 'bundle/manifold-bundle.json', 'brokers/coverage.json', 'brokers/emqx/README.md', 'brokers/emqx/rules.json', 'brokers/emqx/raw-to-uns.sql', 'brokers/hivemq/README.md', 'brokers/hivemq/raw-to-uns/policy.json', 'brokers/hivemq/raw-to-uns/script.js', 'brokers/hivemq/raw-to-uns/schema.json']) {
    assert.ok(paths.includes(p), `missing ${p}`);
  }
  assert.ok(paths.some((p) => /^spec\/schemas\/.+\.schema\.json$/.test(p)));
  assert.match(fileOf(all, 'README.md'), /## Plant data\n\nThe samples hold real values captured from the plant/);
  assert.strictEqual(all.manifest.containsPlantData, true);
  assert.strictEqual(all.preview.warnings[0].message.startsWith('The samples hold real values'), true, 'the plant-data notice comes first');
  // manifest lists every other file with its real hash
  const crypto = require('crypto');
  assert.deepStrictEqual(all.manifest.files.map((f) => f.path), paths.filter((p) => p !== 'manifest.json'));
  for (const f of all.manifest.files) assert.strictEqual(f.sha256, crypto.createHash('sha256').update(fileOf(all, f.path)).digest('hex'), f.path);
  assert.deepStrictEqual(all.preview.files.map((f) => f.path), paths);

  // Captured values that cannot be confused with anything else in the files.
  const marked = ctxOf(F.plantStore(), { b1: [{ topic: 'plant/a/raw/temp', payload: '7770123' }, { topic: 'plant/a/raw/motor', payload: '{"rpm":8880456}' }] });
  const withSamples = await exportArtifacts.buildExport({ selection }, marked);
  const text = (b) => b.files.map((f) => f.data).join('\n');
  for (const value of ['7770123', '8880456']) assert.ok(text(withSamples).includes(value), `the samples hold ${value}`);
  const everything = await exportArtifacts.buildExport({ selection, includeSamples: false }, marked);
  for (const value of ['7770123', '8880456', '777012.3']) assert.ok(!text(everything).includes(value), `a captured value (${value}) is in an export without samples`);
  assert.ok(everything.files.every((f) => !f.path.startsWith('vectors/')));

  const bare = await exportArtifacts.buildExport({ selection, includeSamples: false, artifacts: ['spec'] }, ctx);
  assert.ok(bare.files.every((f) => !f.path.startsWith('vectors/') && !f.path.startsWith('bundle/') && !f.path.startsWith('brokers/')));
  assert.match(fileOf(bare, 'README.md'), /made without samples/);
  assert.match(fileOf(bare, 'spec/specification.md'), /made without samples, so it holds no test vectors/);
  assert.strictEqual(bare.manifest.includesSamples, false);

  const one = await exportArtifacts.buildExport({ selection, artifacts: ['brokers'], brokerTargets: ['emqx'] }, ctx);
  assert.ok(one.files.every((f) => !f.path.startsWith('brokers/hivemq/')));
  assert.deepStrictEqual(one.preview.coverage.map((c) => c.target), ['emqx']);

  const { buffer, fileName } = await exportArtifacts.buildArchive({ selection }, ctx);
  assert.strictEqual(fileName, 'manifold-export-20260102-030405.zip');
  assert.deepStrictEqual(readZip(buffer).map((f) => f.path), paths);
});

test('spec pack: CSV, AsyncAPI, schemas and the written specification agree with the items', async () => {
  const profiles = F.plantStore();
  profiles.upsertIn('devices', 'dev1', F.METER);
  profiles.upsertIn('bindings', 'g3', { name: 'Meter SpB', enabled: true, source: { type: 'device', deviceId: 'dev1', tags: 'all' }, target: { mode: 'sparkplug', brokerId: 'b1', group: 'Acme', edge: 'Dallas' } });
  const built = await exportArtifacts.buildExport({ selection: { pipelines: ['p1'], models: ['m1'], mappings: ['g1', 'g3'] }, artifacts: ['spec'] }, ctxOf(profiles));
  // tags.csv
  const lines = fileOf(built, 'spec/tags.csv').trimEnd().split('\r\n');
  assert.strictEqual(lines[0], 'item_kind,item_name,broker,output_topic,topic_is_pattern,member,source,payload_format,data_type,unit,scale,offset,precision,limits,range_min,range_max,deadband,description,quality,timestamp,retain,qos');
  assert.ok(lines.includes('mapping,Filler,Plant broker,acme/dallas/line4/filler/temperature,no,,mqtt plant/a/raw/temp,"envelope {v,t,q,u}",float64,degC,0.1,0,,,,,,,field q,field t (ms since epoch),yes,0'), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('pipeline,Raw to UNS,Plant broker,acme/{level2}/{levels4plus},yes,')));
  assert.ok(lines.some((l) => l.startsWith('mapping,Meter SpB,Plant broker,spBv1.0/Acme/DDATA/Dallas/Meter_SpB,no,temp,device dev1 temp,Sparkplug B metric,float32,degC')));
  assert.strictEqual(csvCell('=SUM(A1)'), "'=SUM(A1)", 'formula text is defused');
  assert.strictEqual(csvCell('a "b", c'), '"a ""b"", c"');
  assert.strictEqual(csvCell(-3), '-3');
  // AsyncAPI 3.0.0: structure and every $ref resolves
  const doc = JSON.parse(fileOf(built, 'spec/asyncapi.json'));
  assert.strictEqual(doc.asyncapi, '3.0.0');
  assert.deepStrictEqual(Object.values(doc.servers).map((s) => [s.host, s.protocol]), [['broker.invalid:1883', 'mqtt']], 'no real broker address');
  const refs = [];
  (function walk(o) {
    if (o && typeof o === 'object') {
      if (typeof o.$ref === 'string') refs.push(o.$ref);
      Object.values(o).forEach(walk);
    }
  })(doc);
  assert.ok(refs.length > 10);
  for (const r of refs) {
    let node = doc;
    for (const k of r.slice(2).split('/')) node = node?.[k];
    assert.ok(node !== undefined, `unresolved ${r}`);
  }
  const out = Object.values(doc.operations).find((o) => o.action === 'send' && doc.channels[o.channel.$ref.split('/').pop()].address === 'acme/{level2}/{levels4plus}');
  assert.deepStrictEqual(out.bindings.mqtt, { qos: 1, retain: true, bindingVersion: '0.2.0' });
  const ch = doc.channels[out.channel.$ref.split('/').pop()];
  assert.deepStrictEqual(Object.keys(ch.parameters).sort(), ['level2', 'levels4plus']);
  assert.ok(Object.values(doc.operations).some((o) => o.action === 'receive' && doc.channels[o.channel.$ref.split('/').pop()].address === 'plant/{level2}/raw/{rest}'), 'the consumed input channel');
  // one schema file per distinct shape, each referenced from the specification
  const schemaFiles = built.files.filter((f) => f.path.startsWith('spec/schemas/'));
  const spec = fileOf(built, 'spec/specification.md');
  for (const f of schemaFiles) {
    const s = JSON.parse(f.data);
    assert.strictEqual(s.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.ok(spec.includes(f.path.replace('spec/', '')), `${f.path} is not referenced`);
  }
  assert.ok(schemaFiles.some((f) => f.path === 'spec/schemas/asset-status.schema.json') && schemaFiles.some((f) => f.path === 'spec/schemas/model-pump-7-object.schema.json'));
  // Sparkplug: structure instead of a JSON Schema
  const sp = JSON.parse(fileOf(built, 'spec/sparkplug.json'));
  assert.deepStrictEqual([sp.nodes[0].group, sp.nodes[0].node, sp.nodes[0].devices[0].device], ['Acme', 'Dallas', 'Meter_SpB']);
  assert.deepStrictEqual(sp.nodes[0].devices[0].metrics.map((m) => [m.name, m.datatype]), [['temp', 'Float'], ['count', 'UInt16']]);
  assert.strictEqual(sp.nodes[0].devices[0].metrics[0].properties.engUnit, 'degC');
  assert.match(spec, /## Pipeline: Raw to UNS/);
  assert.match(spec, /Sparkplug B on broker "Plant broker": group `Acme`, edge node `Dallas`/);
  assert.match(fileOf(built, 'spec/topic-tree.txt'), /`-- pump7 {4}\[object, retained, QoS 0 {2}<- model "Pump 7"\]/);
});

// ---- broker targets -------------------------------------------------------------------------

test('emqx: the rule of the fixture pipeline matches the golden file', async () => {
  const built = await exportArtifacts.buildExport({ selection: { pipelines: ['p1'] }, artifacts: ['brokers'], brokerTargets: ['emqx'], includeSamples: false }, ctxOf(F.plantStore()));
  const sql = fileOf(built, 'brokers/emqx/raw-to-uns.sql');
  const golden = path.join(GOLDEN, 'emqx-raw-to-uns.sql');
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(golden, sql);
  assert.strictEqual(sql, fs.readFileSync(golden, 'utf8'));
  const rules = JSON.parse(fileOf(built, 'brokers/emqx/rules.json'));
  const rule = rules.rules[0].rule;
  assert.strictEqual(rule.enable, true);
  assert.deepStrictEqual(rule.actions, [{ function: 'republish', args: { topic: '${out_topic}', payload: '${out_payload}', qos: 1, retain: true } }]);
  assert.ok(sql.endsWith(`${rule.sql}\n`));
  assert.ok(!rule.sql.split("jq('")[1].split("', map_put(")[0].includes("'"), 'the jq program holds no single quote (rule SQL cannot escape one)');
});

test('emqx: literals are ASCII without quotes; refusals; partial rules are emitted switched off', () => {
  assert.strictEqual(emqx.lit("d'or é ☃"), '"d\\u0027or \\u00e9 \\u2603"');
  const item = (transforms, over = {}) => ({ kind: 'pipeline', key: 'pipeline:x', id: 'x', name: 'X', redacted: [], config: { source: { brokerId: 'b', filter: 'in/#' }, transforms, target: { type: 'mqtt', brokerId: 'b' }, ...over } });
  const full = emqx.translate(item([{ type: 'set', values: { site: "d'or" } }, { type: 'repath', to: 'out/{2-}' }]));
  assert.strictEqual(full.status, 'full');
  assert.ok(!full.program.includes("'"));
  assert.ok(full.steps.every((s) => s.status === 'translated'));
  assert.ok(full.refusedInputs.some((r) => /not valid UTF-8/.test(r)) && full.refusedInputs.some((r) => /array payloads/.test(r)));
  // sparkplugFlatten cannot be translated: PARTIAL, named, and created disabled
  const partial = emqx.translate(item([{ type: 'sparkplugFlatten' }, { type: 'repath', to: 'out/{2-}' }]));
  assert.strictEqual(partial.status, 'partial');
  assert.strictEqual(partial.rule.enable, false);
  assert.match(partial.rule.description, /^PARTIAL \(not translated: Step 1 \(sparkplugFlatten\)\)/);
  assert.match(partial.program, /refused: a Sparkplug B topic/);
  // a second broker is not something republish can reach
  const bridged = emqx.translate(item([], { target: { type: 'mqtt', brokerId: 'other' } }));
  assert.strictEqual(bridged.status, 'partial');
  assert.ok(bridged.steps.some((s) => s.step === 'Delivery to the target broker' && s.status === 'not-translated'));
  // nothing is emitted for: historian targets, redacted items, models, mappings, unsafe filters
  for (const [it, re] of [
    [item([], { target: { type: 'historian', historianId: 'h' } }), /historian/],
    [{ ...item([]), redacted: ['transforms[0].values.token'] }, /secret redaction blanked 1 field/],
    [{ ...item([]), kind: 'model' }, /state kept between messages/],
    [{ ...item([]), kind: 'mapping', config: { source: { type: 'device' } } }, /not MQTT/],
    [item([], { source: { brokerId: 'b', filter: 'a"b/#' } }), /quote/]
  ]) {
    for (const target of [emqx, hivemq]) {
      const t = target.translate(it);
      assert.strictEqual(t.status, 'none');
      assert.ok(!t.rule && !t.policy && !t.script);
      assert.match(t.reasons.join(' '), re);
    }
  }
});

test('coverage report: every item and target says what was translated, what was not, and why', async () => {
  const built = await exportArtifacts.buildExport({ selection: { pipelines: ['p1'], models: ['m1'], mappings: ['g1'] }, artifacts: ['brokers'], includeSamples: false }, ctxOf(F.plantStore()));
  const cov = JSON.parse(fileOf(built, 'brokers/coverage.json'));
  assert.deepStrictEqual(cov.targets.map((t) => [t.target, t.verification.runAgainstBroker]), [['emqx', true], ['hivemq', false]]);
  for (const t of cov.targets) {
    assert.deepStrictEqual(t.items.map((i) => i.item), ['mapping:g1', 'pipeline:p1', 'model:m1']);
    for (const i of t.items) {
      if (i.status === 'none') assert.ok(i.reasons.length && i.steps.length === 0, `${t.target} ${i.item}`);
      else assert.ok(i.steps.length >= 5 && i.steps.every((s) => ['translated', 'not-translated'].includes(s.status) && s.detail), `${t.target} ${i.item}`);
      if (i.status === 'partial') assert.ok(i.steps.some((s) => s.status === 'not-translated'));
      if (i.status === 'full') assert.ok(i.steps.every((s) => s.status === 'translated'));
    }
  }
  assert.deepStrictEqual(cov.targets[0].items.map((i) => i.status), ['none', 'full', 'none']);
  assert.deepStrictEqual(cov.targets[1].items.map((i) => i.status), ['none', 'partial', 'none']);
  // HiveMQ output says in the export itself that it was not run against a real broker
  for (const p of ['brokers/hivemq/README.md', 'brokers/hivemq/raw-to-uns/script.js', 'README.md']) assert.match(fileOf(built, p), /NOT RUN AGAINST A REAL BROKER|\| NO \|/, p);
  assert.match(fileOf(built, 'brokers/hivemq/README.md'), /^\*\*NOT RUN AGAINST A REAL BROKER\.\*\*/m);
  assert.match(cov.targets[1].verification.statement, /^NOT RUN AGAINST A REAL BROKER/);
  assert.ok(built.preview.warnings.some((w) => /HiveMQ Data Hub: NOT RUN AGAINST A REAL BROKER/.test(w.message)));
  assert.ok(built.preview.warnings.some((w) => w.item === 'pipeline:p1' && /PARTIAL\. Not translated: Payload encoding; QoS and retain/.test(w.message)));
  assert.deepStrictEqual(brokerRules.listTargets().map((t) => t.id), ['emqx', 'hivemq']);
});

test('hivemq: the generated script, run in a sandbox, publishes what the pipeline engine publishes', async () => {
  const profiles = F.plantStore();
  const routes = [
    [{ type: 'repath', to: 'out/{2}/{3-}' }, { type: 'scale', mul: 0.1 }, { type: 'envelope' }],
    [{ type: 'repath', to: 'out/{topic}' }, { type: 'pick', fields: ['temp', 'a'] }, { type: 'rename', map: { temp: 'temperature' } }, { type: 'set', values: { unit: 'degC' } }],
    [{ type: 'repath', to: 'out/n/{2}' }, { type: 'numeric', field: 'temp' }, { type: 'scale', mul: 2, add: 1 }],
    [{ type: 'repath', to: 'in/loop/{2}' }, { type: 'scale', field: 'temp', mul: 3 }]
  ];
  routes.forEach((transforms, i) => profiles.upsertIn('pipelines', `h${i}`, { name: `H${i}`, enabled: true, source: { brokerId: 'b1', filter: 'in/#' }, transforms, target: { type: 'mqtt', brokerId: 'b1' } }));
  const payloads = ['215', '{"temp":215,"a":1,"b":2}', '{"temp":"21"}', '{"temp":"abc"}', '{"v":5,"t":1700000000000,"q":64}', '[1,2]', 'null', 'true', '{"temp":"0x10"}', '{"temp":[5]}', '"text"'];
  const samples = payloads.flatMap((p) => [{ topic: 'in/a/b', payload: p }, { topic: 'in/NDATA/x', payload: p }]);
  const ctx = ctxOf(profiles);
  const keys = routes.map((_, i) => `h${i}`);
  const items = buildItems({ pipelines: keys }, ctx);
  const v = await buildVectors(items, ctx, { samples: Object.fromEntries(items.map((it) => [it.key, samples])), maxSamples: 200 });
  let compared = 0;
  let refused = 0;
  for (const item of items) {
    const t = hivemq.translate(item);
    assert.strictEqual(t.status, 'partial');
    const sandbox = { result: null };
    vm.createContext(sandbox);
    vm.runInContext(`${t.script}\nthis.transform = transform;`, sandbox);
    for (const c of v.items.find((x) => x.key === item.key).cases) {
      const pubs = [];
      const original = { topic: c.input.topic, payload: JSON.parse(JSON.stringify(c.input.payload)) };
      const returned = sandbox.transform(original, { arguments: {}, branches: { [hivemq.BRANCH]: { addPublish: (p) => pubs.push(JSON.parse(JSON.stringify(p))) } } });
      assert.deepStrictEqual(JSON.parse(JSON.stringify(returned)), { topic: c.input.topic, payload: c.input.payload }, 'the original message passes unchanged');
      const exp = c.expected[0];
      const usesEnvelope = item.config.transforms.some((x) => x.type === 'envelope');
      // Refused by design: a text result (the policy can only serialise JSON) and Sparkplug topics where the envelope needs the decoded payload.
      const refusedCase = exp && (exp.payloadEncoding === 'utf8' || (usesEnvelope && /NDATA/.test(c.input.topic)));
      if (!exp || refusedCase) {
        // Either Manifold publishes nothing, or this is an input the README lists as refused: nothing may be published.
        assert.deepStrictEqual(pubs, [], `${item.name} ${c.input.topic} ${JSON.stringify(c.input.payload)}`);
        if (exp) refused++;
        continue;
      }
      assert.strictEqual(pubs.length, 1, `${item.name} ${c.input.topic} ${JSON.stringify(c.input.payload)}`);
      const got = pubs[0];
      for (const p of exp.arrivalTime || []) if (p === '/t') got.payload.t = exp.payload.t; // the script uses its own clock
      assert.deepStrictEqual(got, { topic: exp.topic, payload: exp.payload }, `${item.name} ${c.input.topic} ${JSON.stringify(c.input.payload)}`);
      compared++;
    }
  }
  assert.ok(compared >= 40, `compared ${compared}`);
  assert.ok(refused >= 2, `refused ${refused}`);
});
