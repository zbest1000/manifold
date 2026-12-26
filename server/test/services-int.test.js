const { test } = require('node:test');
const assert = require('node:assert');
const { Agent } = require('undici');

const MqttManager = require('../services/mqttManager');
const historians = require('../services/historians');

/**
 * Integration against REAL third-party services — EMQX, InfluxDB, TimescaleDB,
 * and Timebase running as CI service containers (see .github/workflows/ci.yml).
 * These exist because fake-based tests only verify our own assumptions: this
 * layer fails if our client options, line protocol, or auth handling are wrong
 * against the actual products.
 *
 * Gated on INTEGRATION=1 so the suite stays runnable on a laptop without
 * docker; in CI the integration job sets the env and the URLs.
 *
 * Every test carries an explicit timeout and does its cleanup in finally:
 * against real services a hung connection otherwise keeps the event loop
 * alive and the whole CI job spins until the 6-hour kill.
 */

const ENABLED = process.env.INTEGRATION === '1';
const OPTS = (extra = {}) => ({ skip: !ENABLED, timeout: 90_000, ...extra });
const EMQX_HOST = process.env.INTEGRATION_EMQX_HOST || '127.0.0.1';
const EMQX_PORT = Number(process.env.INTEGRATION_EMQX_PORT || 1883);
const EMQX_WS_PORT = Number(process.env.INTEGRATION_EMQX_WS_PORT || 8083);
const INFLUX_URL = process.env.INTEGRATION_INFLUX_URL || 'http://127.0.0.1:8086';
const INFLUX_TOKEN = process.env.INTEGRATION_INFLUX_TOKEN || 'manifold-ci-token';
const INFLUX_ORG = process.env.INTEGRATION_INFLUX_ORG || 'manifold';
const INFLUX_BUCKET = process.env.INTEGRATION_INFLUX_BUCKET || 'ci';
const TSDB_HOST = process.env.INTEGRATION_TSDB_HOST || '127.0.0.1';
const TSDB_PORT = Number(process.env.INTEGRATION_TSDB_PORT || 5432);
const TIMEBASE_URL = process.env.INTEGRATION_TIMEBASE_URL || 'http://127.0.0.1:4511';

const until = async (fn, ms = 15000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return fn();
};

test('EMQX: manager connects, auto-subscribes, and ingests real retained traffic', OPTS(), async () => {
  const manager = new MqttManager({ emit() {} });
  try {
    manager.connectToBroker({ id: 'emqx', host: EMQX_HOST, port: EMQX_PORT, name: 'ci-emqx' });
    assert.ok(await until(() => manager.getConnection('emqx')?.status === 'connected'), 'must connect to EMQX');

    // Both retained: stock EMQX refuses '#' at QoS 1 (SUBACK 0x80) and the
    // manager falls back to QoS 0 — retained messages are delivered whenever
    // that (re)subscription lands, so the test doesn't race the SUBACK round.
    await manager.publish('emqx', 'ci/plant/line1/temp', { v: 21.5 }, { retain: true });
    await manager.publish('emqx', 'ci/plant/line1/press', '3.1', { qos: 1, retain: true });

    // Wait for the two topics themselves, not for a count: the broker's own topics ($SYS) and
    // retained leftovers also land in the store and could satisfy a count before ours arrive.
    const arrived = () => manager.resolveSubscriptions('emqx', ['ci/plant/+/temp', 'ci/plant/+/press']).results.every((r) => r.matchCount === 1);
    assert.ok(await until(arrived), 'published topics must round-trip through the broker into the store');

    // The wildcard-resolution engine against real EMQX-delivered topics.
    const resolved = manager.resolveSubscriptions('emqx', ['ci/plant/+/temp']);
    assert.strictEqual(resolved.results[0].matchCount, 1);
    assert.strictEqual(resolved.results[0].sample[0].topic, 'ci/plant/line1/temp');
  } finally {
    manager.shutdown();
  }
});

test('EMQX: MQTT 5 over WebSocket round-trips user properties', OPTS(), async () => {
  // The unit tests only prove we hand mqtt.js the right URL/options; this
  // proves a real broker accepts ws + protocolVersion 5 and echoes the
  // per-message properties back through the intake into the store.
  const manager = new MqttManager({ emit() {} });
  try {
    manager.connectToBroker({
      id: 'emqx-ws5',
      host: EMQX_HOST,
      port: EMQX_WS_PORT,
      protocol: 'ws',
      wsPath: '/mqtt',
      mqttVersion: 5,
      name: 'ci-emqx-ws5'
    });
    assert.ok(
      await until(() => manager.getConnection('emqx-ws5')?.status === 'connected'),
      'must connect to EMQX over ws with MQTT 5'
    );

    await manager.publish('emqx-ws5', 'ci/ws5/props', { v: 1 }, {
      retain: true,
      properties: { userProperties: { run: 'ci', unit: 'line1' }, contentType: 'application/json' }
    });

    const surfaced = await until(() => {
      const { topics } = manager.getTopics('emqx-ws5');
      const t = topics.find((x) => x.topic === 'ci/ws5/props');
      return t?.properties?.userProperties?.run === 'ci' && t?.properties?.contentType === 'application/json';
    });
    assert.ok(surfaced, 'MQTT 5 user properties must survive the broker round-trip into the topic store');
  } finally {
    manager.shutdown();
  }
});

test('InfluxDB: line-protocol writes land and can be queried back via Flux', OPTS(), async () => {
  const conn = { type: 'influxdb', url: INFLUX_URL, org: INFLUX_ORG, bucket: INFLUX_BUCKET, token: INFLUX_TOKEN, measurement: 'ci_test' };
  const tag = `ci/run/${Date.now()}`;
  await historians.writePoints(conn, [
    { tag, ts: Date.now() - 1000, value: 41 },
    { tag, ts: Date.now(), value: 42 }
  ]);

  const flux = `from(bucket:"${INFLUX_BUCKET}") |> range(start:-5m) |> filter(fn:(r)=> r._measurement=="ci_test" and r.topic=="${tag}")`;
  const found = await until(async () => {
    const res = await fetch(`${INFLUX_URL}/api/v2/query?org=${encodeURIComponent(INFLUX_ORG)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.flux', Accept: 'application/csv', Authorization: `Token ${INFLUX_TOKEN}` },
      body: flux
    });
    const csv = await res.text();
    return csv.includes('42') && csv.includes('ci_test');
  });
  assert.ok(found, 'written points must be queryable from the real InfluxDB');

  // The Trends read-back path (queryTags + querySeries) against the same
  // instance — the unit tests only prove our Flux/CSV handling against
  // fixtures; this proves it against real InfluxDB output.
  const tagsListed = await until(async () => {
    const tags = await historians.queryTags(conn, { search: tag, limit: 100 }).catch(() => []);
    return tags.includes(tag);
  });
  assert.ok(tagsListed, 'queryTags must list the written topic');

  const seriesBack = await until(async () => {
    const out = await historians
      .querySeries(conn, { tags: [tag], start: Date.now() - 300_000, end: Date.now() + 60_000, maxPoints: 500 })
      .catch(() => null);
    const values = out?.series?.[0]?.points.map((p) => p[1]) || [];
    return values.includes(41) && values.includes(42);
  });
  assert.ok(seriesBack, 'querySeries must return the written values from real InfluxDB');
});

test('TimescaleDB: batch inserts land in a real hypertable and query back', OPTS(), async () => {
  const conn = {
    type: 'timescaledb',
    host: TSDB_HOST,
    port: TSDB_PORT,
    database: 'manifold',
    user: 'manifold',
    password: 'ci-password',
    table: 'ci_samples'
  };
  const tag = `ci/run/${Date.now()}`;
  const { Pool } = require('pg');
  const pool = new Pool({
    host: TSDB_HOST,
    port: TSDB_PORT,
    database: 'manifold',
    user: 'manifold',
    password: 'ci-password',
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true
  });
  try {
    await historians.writePoints(conn, [
      { tag, ts: Date.now() - 1000, value: 41, quality: 192 },
      { tag, ts: Date.now(), value: 42, quality: 192 }
    ]);

    const res = await pool.query('SELECT value, quality FROM ci_samples WHERE topic = $1 ORDER BY ts', [tag]);
    assert.strictEqual(res.rows.length, 2);
    assert.strictEqual(Number(res.rows[1].value), 42);
    assert.strictEqual(Number(res.rows[1].quality), 192);
  } finally {
    await pool.end().catch(() => {});
    await historians.closePools();
  }
});

test('Timebase: TVQ writes hit the real REST API and read back from the dataset', OPTS(), async (t) => {
  // Unlike the other services, Timebase is probed at runtime: local
  // INTEGRATION=1 runs without the timebase/historian container must still
  // pass, so an unreachable API skips instead of failing.
  // Timebase 1.3.4 enables ASP.NET HTTPS redirection with a self-signed dev
  // cert, so http://host:4511 307-redirects to https://host:4512. Both the
  // probe and the raw read-back below must accept that cert; the adapter itself
  // does so via the sslInsecure flag on `conn`.
  const insecure = new Agent({ connect: { rejectUnauthorized: false } });
  const tbFetch = (u, o = {}) => fetch(u, { ...o, dispatcher: insecure });
  const alive = await tbFetch(`${TIMEBASE_URL}/api/datasets`, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.ok)
    .catch(() => false);
  if (!alive) {
    await insecure.close();
    t.skip(`timebase not reachable at ${TIMEBASE_URL}`);
    return;
  }

  // Fresh dataset per run — also proves datasets auto-create on first write
  // (Manifold never pre-creates them).
  const dataset = `ci-run-${Date.now()}`;
  const tag = `ci/run/${Date.now()}`;
  const base = Date.now() - 2000;
  const conn = { type: 'timebase', url: TIMEBASE_URL, dataset, sslInsecure: true };

  const out = await historians.writePoints(conn, [
    { tag, ts: base, value: 41, quality: 192 },
    { tag, ts: base + 1000, value: 42, quality: 192 }
  ]);
  assert.strictEqual(out.written, 2);

  // Read-back via the documented GET:
  //   /api/datasets/{dataset}/data?tagname={tag}&relativeStart=-1h
  // NOTE: tag paths keep literal '/' in the tagname query parameter (the API
  // matches on the raw path), so the tag is NOT encodeURIComponent-ed here.
  // Response shape: { s, e, tl: [{ t: { n, t }, d: [{ t, v, q }] }] }.
  const readUrl = `${TIMEBASE_URL}/api/datasets/${encodeURIComponent(dataset)}/data?tagname=${tag}&relativeStart=-1h`;
  const found = await until(async () => {
    const res = await tbFetch(readUrl);
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    const series = (data?.tl || []).find((s) => s?.t?.n === tag);
    if (!series || !Array.isArray(series.d)) return false;
    const values = series.d.map((p) => Number(p.v));
    return values.includes(41) && values.includes(42);
  });
  assert.ok(found, 'written TVQs must be queryable back from the real Timebase');

  // Our own querySeries against the same instance — proves the start/end
  // query parameters are honored by the real API, not just relativeStart:
  // an in-window query must return both values, and a window that ends
  // BEFORE the writes must return nothing (if the server ignored unknown
  // range params it would fall back to latest-point and this would leak).
  // maxPoints must keep the two writes (1 s apart) in SEPARATE downsample
  // buckets: bucketMs = ceil(window / maxPoints), so 120 s / 2000 = 60 ms ≪ 1 s.
  // (A coarse 100 would merge them into one 1.2 s bucket averaged to 41.5.)
  const inWindow = await historians.querySeries(conn, {
    tags: [tag],
    start: base - 60_000,
    end: base + 60_000,
    maxPoints: 2000
  });
  const values = inWindow.series[0].points.map((p) => p[1]);
  assert.ok(values.includes(41) && values.includes(42), `querySeries must return both TVQs, got ${JSON.stringify(values)}`);

  const beforeWrites = await historians.querySeries(conn, {
    tags: [tag],
    start: base - 120_000,
    end: base - 60_000,
    maxPoints: 100
  });
  assert.strictEqual(beforeWrites.series[0].points.length, 0, 'a window before the writes must be empty');

  await insecure.close();
  await historians.closePools();
});

// ---- Exported EMQX rules ----------------------------------------------------------------
// An export holds an EMQX rule per pipeline and the test vectors the real pipeline engine
// produced. This test uses the export the way an engineer would: it creates the rules through
// the EMQX REST API, publishes each vector input, and requires the broker to republish exactly
// what the vector expects. Inputs the rule is documented to refuse must produce nothing.

const EMQX_API = process.env.INTEGRATION_EMQX_API || `http://${EMQX_HOST}:18083/api/v5`;
const EMQX_API_USER = process.env.INTEGRATION_EMQX_API_USER || 'admin';
const EMQX_API_PASSWORD = process.env.INTEGRATION_EMQX_API_PASSWORD || 'public';

const EXPORT_ROUTES = [
  {
    id: 'scale',
    filter: 'ci-export/scale/+/raw/#',
    target: { qos: 1, retain: false },
    transforms: [{ type: 'repath', to: 'ci-export/out/scale/{3}/{5-}' }, { type: 'scale', mul: 0.1, add: 2 }, { type: 'envelope' }],
    inputs: ['215', '21.5', '"30"', 'true', 'null', '{"v":7,"q":64}', '{"v":7,"t":1700000000000,"q":64}', 'plain text', '{"a":1}', ' 12 ']
  },
  {
    id: 'fields',
    filter: 'ci-export/fields/#',
    target: { qos: 0, retain: false },
    transforms: [
      { type: 'repath', to: 'ci-export/out/fields/{topic}' },
      { type: 'pick', fields: ['temp', 'rpm', 'state'] },
      { type: 'rename', map: { temp: 'temperature' } },
      { type: 'numeric', field: 'temperature' },
      { type: 'scale', field: 'temperature', mul: 2 },
      { type: 'set', values: { unit: 'degC', site: "d'or \u00e9" } }
    ],
    inputs: ['{"temp":"21","rpm":1480,"junk":1}', '{"temp":21.25,"state":"run"}', '{"temp":"abc"}', '{"rpm":5}', '5', '"text"', '{"temp":""}', '{"temp":null,"state":null}']
  },
  {
    id: 'numbers',
    filter: 'ci-export/numbers/+',
    target: { qos: 1, retain: false },
    transforms: [{ type: 'numeric' }, { type: 'repath', to: 'ci-export/out/numbers/{3}' }],
    inputs: ['42', '"42"', '4.2e1', 'abc', '{"a":1}', 'true', '-0.5', '']
  }
];
// Inputs the generated rule refuses by design (listed in brokers/emqx/README.md of an export).
const EXPORT_REFUSED = [
  { topic: 'ci-export/scale/a/raw/x', payload: Buffer.from([0xff, 0xfe, 0x00, 0x01]) },
  { topic: 'ci-export/scale/a/raw/x', payload: Buffer.from('[1,2,3]') },
  { topic: 'ci-export/fields/a', payload: Buffer.from('[{"temp":1}]') },
  { topic: 'ci-export/numbers/a', payload: Buffer.from('0x10') }
];

test('EMQX: rules from an export republish exactly what the test vectors expect', OPTS(), async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const mqtt = require('mqtt');
  const ProfileStore = require('../services/profileStore');
  const exportArtifacts = require('../services/exportArtifacts');

  const profiles = new ProfileStore(fs.mkdtempSync(path.join(os.tmpdir(), 'manifold-export-int-')));
  profiles.upsertBroker('b1', { name: 'ci-emqx', host: EMQX_HOST, port: EMQX_PORT });
  const samples = {};
  for (const r of EXPORT_ROUTES) {
    profiles.upsertIn('pipelines', r.id, { name: `ci export ${r.id}`, enabled: true, source: { brokerId: 'b1', filter: r.filter }, transforms: r.transforms, target: { type: 'mqtt', brokerId: 'b1', ...r.target } });
    const topic = r.filter.replace('+', 'a').replace('#', 'x/y');
    samples[`pipeline:${r.id}`] = r.inputs.map((payload) => ({ topic, payload }));
  }
  const manager = new MqttManager({ emit() {} });
  const created = [];
  let headers;
  let client;
  try {
    const built = await exportArtifacts.buildExport(
      { selection: { pipelines: EXPORT_ROUTES.map((r) => r.id) }, artifacts: ['brokers'], brokerTargets: ['emqx'], samples },
      { profiles, mqttManager: manager, version: 'ci' }
    );
    const file = (p) => built.files.find((f) => f.path === p).data;
    const rules = JSON.parse(file('brokers/emqx/rules.json')).rules;
    const vectors = JSON.parse(file('vectors/vectors.json')).items;
    assert.strictEqual(rules.length, EXPORT_ROUTES.length);
    assert.ok(rules.every((r) => r.coverage === 'full'), 'every route in this test translates in full');

    const login = await fetch(`${EMQX_API}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: EMQX_API_USER, password: EMQX_API_PASSWORD }) });
    assert.strictEqual(login.status, 200, `EMQX API login failed: ${await login.clone().text()}`);
    headers = { 'content-type': 'application/json', authorization: `Bearer ${(await login.json()).token}` };

    for (const r of rules) {
      const res = await fetch(`${EMQX_API}/rules`, { method: 'POST', headers, body: JSON.stringify(r.rule) });
      const body = await res.json();
      assert.strictEqual(res.status, 201, `EMQX rejected the rule for ${r.item}: ${JSON.stringify(body).slice(0, 800)}`);
      created.push(body.id);
    }

    client = mqtt.connect(`mqtt://${EMQX_HOST}:${EMQX_PORT}`, { connectTimeout: 10_000 });
    await new Promise((resolve, reject) => client.once('connect', resolve).once('error', reject));
    const seen = [];
    client.on('message', (topic, buf, pkt) => seen.push({ topic, buf, qos: pkt.qos, retain: pkt.retain }));
    await client.subscribeAsync('ci-export/out/#', { qos: 1 });
    // The rules are active once a probe message comes back republished.
    assert.ok(
      await until(async () => {
        await client.publishAsync('ci-export/numbers/probe', '1', { qos: 1 });
        await new Promise((r) => setTimeout(r, 150));
        return seen.some((s) => s.topic === 'ci-export/out/numbers/probe');
      }),
      'the created rules must start republishing'
    );
    await new Promise((r) => setTimeout(r, 300));

    const publishAndCollect = async (topic, buf, want) => {
      seen.length = 0;
      await client.publishAsync(topic, buf, { qos: 1 });
      if (want) await until(() => seen.length >= want, 5000);
      // Settle: also catches a message that should not have been published.
      await new Promise((r) => setTimeout(r, want ? 100 : 400));
      return seen.slice();
    };

    let compared = 0;
    let silent = 0;
    for (const item of vectors) {
      for (const c of item.cases) {
        const label = `${item.name} <- ${JSON.stringify(c.input.payloadText ?? c.input.payload)}`;
        const buf = c.input.payloadEncoding === 'base64' ? Buffer.from(c.input.payload, 'base64') : Buffer.from(c.input.payloadText ?? String(c.input.payload), 'utf8');
        const out = await publishAndCollect(c.input.topic, buf, c.expected.length);
        assert.strictEqual(out.length, c.expected.length, `${label}: broker republished ${out.length} message(s), Manifold publishes ${c.expected.length}`);
        if (!c.expected.length) {
          silent++;
          continue;
        }
        const e = c.expected[0];
        assert.strictEqual(out[0].topic, e.topic, label);
        assert.strictEqual(out[0].qos, Math.min(e.qos, 1), `${label}: QoS`);
        assert.strictEqual(out[0].retain, false, label);
        const text = out[0].buf.toString('utf8');
        if (e.payloadEncoding === 'json') {
          const got = JSON.parse(text);
          const want = structuredClone(e.payload);
          // Fields listed in arrivalTime hold the broker's receive time: check they are recent, then compare the rest.
          for (const pointer of e.arrivalTime || []) {
            const key = pointer.slice(1);
            assert.ok(Math.abs(got[key] - Date.now()) < 120_000, `${label}: ${pointer} is the arrival time`);
            got[key] = want[key];
          }
          assert.deepStrictEqual(got, want, label);
        } else {
          assert.strictEqual(text, e.payloadText ?? e.payload, label);
        }
        compared++;
      }
    }
    assert.ok(compared >= 18, `compared ${compared} outputs`);
    assert.ok(silent >= 3, `checked ${silent} inputs that publish nothing`);

    for (const r of EXPORT_REFUSED) {
      const out = await publishAndCollect(r.topic, r.payload, 0);
      assert.deepStrictEqual(out.map((o) => [o.topic, o.buf.toString()]), [], `a refused input (${r.topic} ${r.payload.toString('hex')}) must publish nothing`);
    }
  } finally {
    for (const id of created) await fetch(`${EMQX_API}/rules/${encodeURIComponent(id)}`, { method: 'DELETE', headers }).catch(() => {});
    await client?.endAsync(true).catch(() => {});
    manager.shutdown();
  }
});
