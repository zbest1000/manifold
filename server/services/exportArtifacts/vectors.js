'use strict';

const { EventEmitter } = require('events');
const { PipelineEngine } = require('../pipelineEngine');
const ModelEngine = require('../modelEngine');
const { TagBindings } = require('../tagBindings');
const bindingModel = require('../bindingModel');
const { matchFilter } = require('../mqttMatch');
const { encodePayload } = require('../sparkplugEncoder');
const { redactSecrets } = require('../secrets');
const { ExportError } = require('./items');

/**
 * Test vectors: real input messages and the exact output Manifold produces for them.
 *
 * The outputs are NOT computed by a second implementation. Each item is run through the engine
 * class the live system uses (PipelineEngine.onMessage, ModelEngine.onMessage / publish,
 * TagBindings.onSample / onMessage), constructed over
 *   - a profile view that holds only that item (enabled), and
 *   - a recording stand-in for the MQTT manager, the historian outbox and the Sparkplug publisher,
 * so every publish the engine makes is captured instead of sent. Nothing reaches a broker, a
 * historian or a device, and the live engines' state is not touched.
 *
 * Inputs come from the live topic store (the newest message of each source topic) or from the
 * request. Input messages are decoded by the manager's own buildMessage, the same function the
 * intake uses. Fields of a JSON input payload whose names look like credentials are blanked
 * (services/secrets.js) BEFORE the engine runs, so no artifact holds them and the expected output
 * still matches the input the vector shows.
 */

const DEFAULT_SAMPLES = 20;
const MAX_SAMPLES = 200;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const VECTOR_FORMAT = 1;

const tick = () => new Promise((resolve) => setImmediate(resolve));

// ---- payload encoding ---------------------------------------------------------------------

/** Wire bytes -> the fields a vector stores. */
function describeBuffer(buf) {
  const text = buf.toString('utf8');
  if (text.includes('\uFFFD') || !Buffer.from(text, 'utf8').equals(buf)) return { payloadEncoding: 'base64', payload: buf.toString('base64') };
  return describeText(text);
}

function describeText(text) {
  if (text !== '' && /^[\s]*[{["\-0-9tfn]/.test(text)) {
    try {
      return { payloadEncoding: 'json', payload: JSON.parse(text), payloadText: text };
    } catch {
      // not JSON: plain text
    }
  }
  return { payloadEncoding: 'utf8', payload: text };
}

/** A supplied or stored sample -> the bytes that arrive on the wire. */
function sampleBuffer(s) {
  const enc = s.payloadEncoding || (typeof s.payload === 'string' ? 'utf8' : 'json');
  if (enc === 'base64') {
    if (typeof s.payload !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s.payload)) throw new ExportError('a sample with payloadEncoding "base64" needs a base64 string payload');
    return Buffer.from(s.payload, 'base64');
  }
  if (enc === 'json') return Buffer.from(s.payloadText !== undefined ? String(s.payloadText) : JSON.stringify(s.payload === undefined ? null : s.payload), 'utf8');
  if (enc === 'utf8') return Buffer.from(String(s.payload ?? ''), 'utf8');
  throw new ExportError(`sample payloadEncoding must be "utf8", "json" or "base64" (got ${JSON.stringify(String(enc).slice(0, 20))})`);
}

// ---- recording stand-ins ---------------------------------------------------------------------

function recorder(ctx) {
  const m = new EventEmitter();
  m.setMaxListeners(50);
  m.out = [];
  m.stores = new Map();
  m.getConnection = (id) => ({ id, status: 'connected', name: null });
  m.getSubscriptions = () => ['#'];
  m.subscribe = () => {};
  m.resolveSubscriptions = () => ({ results: [{ sample: [], matchCount: 0 }] });
  m.buildMessage = ctx.buildMessage;
  // Same body rule as MqttManager.publish: a string goes out as it is, anything else as JSON.
  m.publish = (brokerId, topic, payload, opts = {}) => {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    m.out.push({ kind: 'mqtt', broker: `broker:${brokerId}`, topic, qos: opts.qos || 0, retain: Boolean(opts.retain), ...describeText(text) });
    return Promise.resolve({ brokerId, topic, size: text.length });
  };
  m.outbox = {
    enqueue(historianId, points) {
      for (const p of points || []) m.out.push({ kind: 'historian', historian: `historian:${historianId}`, tag: p.tag, timestamp: p.ts, value: p.value, quality: p.quality });
    },
    getRouteStats: () => ({})
  };
  m.sparkplug = {
    updateDevice({ brokerId, group, edge, device, metrics }) {
      let payload;
      try {
        payload = encodePayload({ metrics, seq: 0, ts: metrics[0]?.ts || 0 }).toString('base64');
      } catch {
        payload = null; // a value the encoder cannot represent: the decoded metrics below still say what was sent
      }
      m.out.push({
        kind: 'sparkplug',
        broker: `broker:${brokerId}`,
        topic: `spBv1.0/${group}/DDATA/${edge}/${device}`,
        metrics: metrics.map((x) => ({ name: x.name, value: x.value, timestamp: x.ts, ...(x.type ? { type: x.type } : {}) })),
        ...(payload ? { payloadEncoding: 'base64', payload } : {}),
        volatile: ['seq', 'timestamp']
      });
    },
    setDeviceOnline: () => false,
    refreshMetadata: () => false,
    getStatus: () => ({})
  };
  m.take = () => m.out.splice(0, m.out.length);
  return m;
}

/** A profile view holding one item of one collection; devices, profiles and historians read through. */
function isolatedProfiles(real, collection, item) {
  const through = new Set(['devices', 'deviceProfiles', 'historians']);
  return {
    rev: 1,
    listIn: (c) => (c === collection ? [item] : through.has(c) ? real.listIn(c) : []),
    getIn: (c, id) => (c === collection ? (id === item.id ? item : null) : through.has(c) ? real.getIn(c, id) : null),
    getBroker: (id) => real.getBroker?.(id) || null,
    brokers: () => real.brokers?.() || [],
    alertRules: () => [],
    mounts: () => []
  };
}

// ---- inputs ----------------------------------------------------------------------------------

function limitOf(opts) {
  const n = Math.floor(Number(opts?.maxSamples));
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_SAMPLES, n) : DEFAULT_SAMPLES;
}

/** A row of the topic store (or a supplied sample) -> { input, msg }, or { skipped: reason }. */
function prepareMqttInput(ctx, brokerId, row, { captured }) {
  if (row.truncated) return { skipped: `${row.topic}: the stored payload is truncated (larger than the store keeps)` };
  if (row.buffer.length > MAX_PAYLOAD_BYTES) return { skipped: `${row.topic}: the payload is larger than ${MAX_PAYLOAD_BYTES} bytes` };
  let buffer = row.buffer;
  let msg = ctx.buildMessage(brokerId, { topic: row.topic, buffer, qos: row.qos || 0, retain: Boolean(row.retain), ts: row.ts });
  let redacted = false;
  if (!msg.sparkplug && (msg.payloadFormat === 'json' || msg.payloadFormat === 'text')) {
    const clean = redactSecrets(msg.payload);
    const before = typeof msg.payload === 'string' ? msg.payload : JSON.stringify(msg.payload);
    const after = typeof clean === 'string' ? clean : JSON.stringify(clean);
    if (before !== after) {
      redacted = true;
      buffer = Buffer.from(after, 'utf8');
      msg = ctx.buildMessage(brokerId, { topic: row.topic, buffer, qos: row.qos || 0, retain: Boolean(row.retain), ts: row.ts });
    }
  }
  if (msg.sparkplug && ctx.resolveSparkplugNames) ctx.resolveSparkplugNames(brokerId, msg);
  const input = {
    kind: 'mqtt',
    broker: `broker:${brokerId}`,
    topic: row.topic,
    qos: row.qos || 0,
    retain: Boolean(row.retain),
    timestamp: row.ts,
    ...describeBuffer(buffer),
    source: captured ? 'captured' : 'supplied',
    ...(redacted ? { redacted: true } : {}),
    ...(msg.sparkplug ? { decoded: 'sparkplug-b' } : msg.codec ? { decoded: msg.codec.name || 'codec' } : {})
  };
  return { input, msg };
}

function storeRows(ctx, brokerId, topics) {
  const store = ctx.mqttManager?.stores?.get(brokerId);
  if (!store?.getLatest) return [];
  const rows = [];
  for (const topic of topics) {
    const row = store.getLatest(topic);
    if (row) rows.push(row);
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

function observedTopics(ctx, brokerId, filter, limit) {
  const r = ctx.mqttManager?.resolveSubscriptions?.(brokerId, [filter], { sampleLimit: limit });
  return (r?.results?.[0]?.sample || []).map((s) => s.topic);
}

function suppliedRows(samples, { defaultBroker, brokerOf }) {
  if (!Array.isArray(samples)) throw new ExportError('samples for an item must be an array');
  if (samples.length > MAX_SAMPLES) throw new ExportError(`at most ${MAX_SAMPLES} samples per item`);
  const now = Date.now();
  return samples.map((s, i) => {
    if (s === null || typeof s !== 'object' || typeof s.topic !== 'string' || !s.topic) throw new ExportError(`sample ${i + 1}: an MQTT sample needs a topic`);
    if (/[+#]/.test(s.topic) || s.topic.includes('\u0000')) throw new ExportError(`sample ${i + 1}: "${s.topic.slice(0, 60)}" is a filter, not a topic`);
    const brokerId = s.brokerId || brokerOf?.(s.topic) || defaultBroker;
    const ts = Number.isFinite(Number(s.timestamp)) && Number(s.timestamp) > 0 ? Number(s.timestamp) : now + i;
    return { brokerId, row: { topic: s.topic, buffer: sampleBuffer(s), qos: [0, 1, 2].includes(s.qos) ? s.qos : 0, retain: Boolean(s.retain), ts } };
  });
}

// ---- per-kind runs ---------------------------------------------------------------------------

const pointer = (key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1');

/** JSON Pointers of the numbers in `value` that equal `ts`. */
function pointersEqual(value, ts, path = '', out = []) {
  if (value === ts) out.push(path || '/');
  else if (Array.isArray(value)) value.forEach((v, i) => pointersEqual(v, ts, `${path}/${i}`, out));
  else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) pointersEqual(v, ts, `${path}/${pointer(k)}`, out);
  return out;
}

/**
 * Mark what a replay cannot reproduce byte for byte:
 *   volatile     fields set from the wall clock at publish time;
 *   arrivalTime  fields that hold the arrival time of the input (they equal input.timestamp here).
 */
function finish(out, volatileOf, inputTs) {
  return out.map((o) => {
    const v = volatileOf ? volatileOf(o) : null;
    const a = inputTs && o.payloadEncoding === 'json' ? pointersEqual(o.payload, inputTs).filter((p) => !(v || []).includes(p)) : [];
    return { ...o, ...(v && v.length ? { volatile: v } : {}), ...(a.length ? { arrivalTime: a } : {}) };
  });
}

async function runPipeline(item, ctx, opts) {
  const route = { ...item.config, id: item.id, enabled: true };
  const brokerId = route.source?.brokerId;
  const skipped = [];
  let rows;
  const supplied = opts.samples;
  if (supplied) rows = suppliedRows(supplied, { defaultBroker: brokerId }).map((r) => ({ ...r, captured: false }));
  else rows = storeRows(ctx, brokerId, observedTopics(ctx, brokerId, route.source.filter, limitOf(opts))).map((row) => ({ brokerId, row, captured: true }));
  rows = rows.slice(0, limitOf(opts));

  const rec = recorder(ctx);
  const engine = new PipelineEngine({ mqttManager: rec, profiles: isolatedProfiles(ctx.profiles, 'pipelines', route), outbox: rec.outbox });
  const cases = [];
  for (const { brokerId: b, row, captured } of rows) {
    const prep = prepareMqttInput(ctx, b, row, { captured });
    if (prep.skipped) {
      skipped.push(prep.skipped);
      continue;
    }
    const before = { ...(engine.metrics.get(route.id) || { matched: 0, loopBlocked: 0, errors: 0 }) };
    engine.onMessage(prep.msg);
    await tick();
    const expected = finish(rec.take(), null, prep.input.timestamp);
    const after = engine.metrics.get(route.id) || { matched: 0, loopBlocked: 0, errors: 0 };
    const c = { input: prep.input, expected };
    if (!expected.length) {
      if (after.matched === before.matched) c.note = 'The topic does not match the source filter (or the message is on another broker): nothing is produced.';
      else if (after.loopBlocked > before.loopBlocked) c.note = `Not published: ${after.lastError}.`;
      else if (after.errors > before.errors) c.note = `Not published: ${after.lastError}.`;
      else c.note = 'A transform step dropped the message.';
    }
    cases.push(c);
  }
  return { mode: 'independent', startup: [], cases, skipped };
}

async function runModel(item, ctx, opts) {
  const model = { ...item.config, id: item.id, enabled: true };
  const attrs = Array.isArray(model.attributes) ? model.attributes : [];
  const skipped = [];
  let rows = [];
  if (opts.samples) {
    const brokerOf = (topic) => attrs.find((a) => a.source?.topic === topic)?.source?.brokerId;
    rows = suppliedRows(opts.samples, { defaultBroker: attrs[0]?.source?.brokerId, brokerOf }).map((r) => ({ ...r, captured: false }));
  } else {
    const byBroker = new Map();
    for (const a of attrs) {
      if (!a.source?.brokerId || !a.source?.topic) continue;
      if (!byBroker.has(a.source.brokerId)) byBroker.set(a.source.brokerId, new Set());
      byBroker.get(a.source.brokerId).add(a.source.topic);
    }
    for (const [b, topics] of byBroker) for (const row of storeRows(ctx, b, topics)) rows.push({ brokerId: b, row, captured: true });
    rows.sort((x, y) => x.row.ts - y.row.ts);
  }
  rows = rows.slice(0, limitOf(opts));

  const rec = recorder(ctx);
  const engine = new ModelEngine({ mqttManager: rec, profiles: isolatedProfiles(ctx.profiles, 'models', model) });
  const volatile = (o) => (o.kind === 'mqtt' && o.payloadEncoding === 'json' ? ['/_ts', ...(model.envelope ? attrs.map((a) => `/${pointer(a.name)}/t`) : [])] : null);
  const cases = [];
  try {
    for (const { brokerId, row, captured } of rows) {
      const prep = prepareMqttInput(ctx, brokerId, row, { captured });
      if (prep.skipped) {
        skipped.push(prep.skipped);
        continue;
      }
      engine.onMessage(prep.msg);
      // The engine would publish 200 ms after the last change (or on its interval): run that publish now.
      const s = engine._state(model.id);
      clearTimeout(s.debounce);
      engine.publish(model);
      await tick();
      const expected = finish(rec.take(), volatile, prep.input.timestamp);
      const c = { input: prep.input, expected };
      if (!expected.length) c.note = engine._state(model.id).lastError ? `Not published: ${engine._state(model.id).lastError}.` : 'No attribute reads this topic: nothing is produced.';
      cases.push(c);
    }
  } finally {
    for (const s of engine.state.values()) {
      clearTimeout(s.debounce);
      clearInterval(s.timer);
    }
  }
  return { mode: 'sequence', startup: [], cases, skipped };
}

/** Newest known sample of a non-MQTT tag, like the mapping preview reads it: { v, q, t, type } or null. */
function latestTagSample(ctx, unit, tag) {
  if (unit.sourceType === 'iot' && ctx.iot && unit.iot) {
    const t = ctx.iot.rawDevice?.(unit.iot.brokerId, unit.iot.deviceId)?.tags.get(tag.address);
    if (t?.rx) return { v: t.value, q: t.q, t: t.t || t.rx, type: t.type };
    return null;
  }
  if (unit.sourceType === 'device' && ctx.devices?.getValues) {
    const v = ctx.devices.getValues(unit.sourceId)?.[tag.address];
    if (v) return { v: v.v, q: v.q, t: v.tRead, type: v.type };
  }
  return ctx.bindings?.latest?.(unit.id, tag.name) || null;
}

async function runMapping(item, ctx, opts) {
  const binding = { ...item.config, id: item.id, enabled: true };
  const src = binding.source || {};
  const skipped = [];
  const limit = limitOf(opts);
  const mqttLike = src.type === 'mqtt' || src.type === 'sparkplug';
  /** steps: [{ input, msg } | { input, sample }] */
  const steps = [];

  if (mqttLike) {
    let rows;
    if (opts.samples) rows = suppliedRows(opts.samples, { defaultBroker: src.brokerId }).map((r) => ({ ...r, captured: false }));
    else {
      let topics;
      if (src.type === 'sparkplug') topics = observedSparkplug(ctx, src, limit * 4);
      else if (src.tags === 'all') topics = observedTopics(ctx, src.brokerId, String(src.filter || ''), limit).filter((t) => !t.startsWith('spBv1.0/'));
      else topics = bindingModel.tagEntries(src).filter((e) => e.enabled !== false).map((e) => String(e.address));
      rows = storeRows(ctx, src.brokerId, topics).map((row) => ({ brokerId: src.brokerId, row, captured: true }));
      if (src.type === 'sparkplug') rows.sort((a, b) => birthFirst(a.row.topic) - birthFirst(b.row.topic) || a.row.ts - b.row.ts);
    }
    for (const { brokerId, row, captured } of rows.slice(0, limit)) {
      const prep = prepareMqttInput(ctx, brokerId, row, { captured });
      if (prep.skipped) skipped.push(prep.skipped);
      else steps.push(prep);
    }
  } else if (opts.samples) {
    if (!Array.isArray(opts.samples)) throw new ExportError('samples for an item must be an array');
    const now = Date.now();
    opts.samples.slice(0, limit).forEach((s, i) => {
      if (s === null || typeof s !== 'object' || s.address === undefined || s.address === null || s.address === '') throw new ExportError(`sample ${i + 1}: a tag sample needs an address (the tag key or node id)`);
      steps.push({ tagSample: { address: String(s.address), deviceId: s.deviceId ? String(s.deviceId) : null, v: s.value, q: Number.isFinite(Number(s.quality)) ? Number(s.quality) : 192, t: Number(s.timestamp) > 0 ? Number(s.timestamp) : now + i, type: s.dataType || undefined }, captured: false });
    });
  }

  const rec = recorder(ctx);
  const iso = isolatedProfiles(ctx.profiles, 'bindings', binding);
  const tb = new TagBindings({ mqttManager: rec, opcuaManager: null, profiles: iso, sparkplugPublisher: rec.sparkplug, outbox: rec.outbox, ledgerFile: null, heartbeatTickMs: 3_600_000, objectFlushMs: 3_600_000, retryMs: 3_600_000, brokerPollMs: 3_600_000 });
  // What the live engine knows about sources reads through; the topic set of a filter is the sample set.
  bindingModel.attachServerMeta(iso, (connectionId, nodeId) => bindingModel.serverMetaOf(ctx.profiles, connectionId, nodeId));
  bindingModel.attachIotSource(iso, { device: (b, d) => bindingModel.iotDeviceOf(ctx.profiles, b, d), readFilters: () => [] });
  const sampleTopics = steps.filter((s) => s.input).map((s) => s.input.topic);
  bindingModel.attachTopicSource(iso, (_brokerId, filter) => [...new Set(sampleTopics)].filter((t) => matchFilter(filter, t)).sort());

  const cases = [];
  let startup;
  const volatile = (o) => {
    if (o.kind !== 'mqtt' || o.payloadEncoding !== 'json') return null;
    if (o.topic.endsWith('/_meta')) return ['/updatedAt'];
    if (o.topic.endsWith('/_status')) return ['/since'];
    return null;
  };
  try {
    tb.start();
    await tick();
    const units = [...tb.index().units.values()];
    // Captured tag samples need the expanded units (their tag list).
    if (!mqttLike && !opts.samples) {
      const found = [];
      for (const unit of units) {
        for (const tag of unit.tags) {
          const smp = latestTagSample(ctx, { ...unit, id: unit.id }, tag);
          if (smp) found.push({ tagSample: { address: tag.address, deviceId: unit.deviceId || null, sourceId: unit.sourceId, v: smp.v, q: smp.q ?? 192, t: smp.t || Date.now(), type: smp.type }, captured: true });
        }
      }
      found.sort((a, b) => a.tagSample.t - b.tagSample.t);
      steps.push(...found.slice(0, limit));
    }
    // Sources that are not MQTT report "online" through their adapter; say so here once.
    const sources = new Set(units.filter((u) => u.sourceType !== 'mqtt').map((u) => `${u.sourceType}\u0000${u.sourceId}`));
    for (const key of sources) {
      const [sourceType, sourceId] = key.split('\u0000');
      tb.onSourceState({ sourceType, sourceId, state: 'online', reason: 'connected' });
    }
    await tick();
    await tick();
    startup = finish(rec.take(), volatile);

    for (const step of steps) {
      let input;
      if (step.msg) {
        input = step.input;
        tb.onMessage(step.msg);
      } else {
        const s = step.tagSample;
        const targets = units.filter((u) => u.sourceType !== 'mqtt' && (!s.deviceId || u.deviceId === s.deviceId) && (!s.sourceId || u.sourceId === s.sourceId) && u.tags.some((t) => t.address === s.address));
        const unit = targets[0];
        input = {
          kind: 'tag',
          sourceType: src.type,
          ...(unit?.deviceId ? { device: `device:${unit.deviceId}` } : src.type === 'opcua' ? { connection: `opcua:${src.connectionId}` } : {}),
          address: s.address,
          value: redactSecrets(s.v),
          quality: s.q,
          timestamp: s.t,
          ...(s.type ? { dataType: s.type } : {}),
          source: step.captured ? 'captured' : 'supplied'
        };
        if (unit) tb.onSample({ sourceType: unit.sourceType, sourceId: unit.sourceId, address: s.address, v: input.value, type: s.type, q: s.q, tRead: s.t });
      }
      // Object payloads flush at the end of a source batch (or 50 ms later): run that flush now.
      for (const unit of [...tb._dirtyObjects.values()]) tb._flushObject(unit);
      await tick();
      const expected = finish(rec.take(), volatile, input.timestamp);
      const c = { input, expected };
      if (!expected.length) c.note = 'Nothing is published: the value equals the last published one (report by exception), or no tag of the mapping reads this input.';
      cases.push(c);
    }
  } finally {
    tb.stop();
    clearTimeout(tb._metaTimer);
    tb.mqttSource?.close?.();
  }
  return { mode: 'sequence', startup, cases, skipped };
}

const birthFirst = (topic) => (/\/(N|D)BIRTH\//.test(topic) ? 0 : 1);

function observedSparkplug(ctx, src, limit) {
  const topics = observedTopicsRaw(ctx, src.brokerId, `spBv1.0/${src.group}/+/${src.edge}/#`, limit);
  return topics.filter((t) => {
    const p = t.split('/');
    if (!/^(N|D)(BIRTH|DATA)$/.test(p[2] || '')) return false;
    return src.device ? p[4] === src.device : true;
  });
}

function observedTopicsRaw(ctx, brokerId, filter, limit) {
  const r = ctx.mqttManager?.resolveSubscriptions?.(brokerId, [filter], { sampleLimit: limit });
  return (r?.results?.[0]?.sample || []).map((s) => s.topic);
}

// ---- entry point -------------------------------------------------------------------------------

/**
 * Vectors for a list of export items.
 *   opts.samples     { '<kind>:<id>': [sample] } supplied inputs (used INSTEAD of captured ones for that item)
 *   opts.maxSamples  inputs per item (default 20, at most 200)
 * -> { format, items: [{ key, kind, id, name, mode, startup, cases, skipped }], warnings }
 */
async function buildVectors(items, ctx, opts = {}) {
  const supplied = opts.samples || {};
  if (supplied === null || typeof supplied !== 'object' || Array.isArray(supplied)) throw new ExportError('samples must be an object keyed by "<kind>:<id>"');
  const keys = new Set(items.map((i) => i.key));
  for (const k of Object.keys(supplied)) if (!keys.has(k)) throw new ExportError(`samples names "${String(k).slice(0, 80)}", which is not a selected item (keys look like "pipeline:<id>")`);
  const run = { pipeline: runPipeline, model: runModel, mapping: runMapping };
  const context = withDecoder(ctx);
  const out = [];
  const warnings = [];
  for (const item of items) {
    const samples = Object.hasOwn(supplied, item.key) ? supplied[item.key] : null;
    let result;
    try {
      result = await run[item.kind](item, context, { samples, maxSamples: opts.maxSamples });
    } catch (error) {
      if (error instanceof ExportError) throw error;
      warnings.push({ item: item.key, message: `Vectors could not be generated for ${item.kind} "${item.name}": ${error.message}` });
      result = { mode: item.vectorMode, startup: [], cases: [], skipped: [] };
    }
    for (const s of result.skipped) warnings.push({ item: item.key, message: `A sample was left out: ${s}.` });
    if (!result.cases.length) {
      warnings.push({
        item: item.key,
        message: `No sample input is available for ${item.kind} "${item.name}": nothing has been captured for its sources yet. Publish to the sources and export again, or supply samples in the request.`
      });
    }
    out.push({ key: item.key, kind: item.kind, id: item.id, name: item.name, mode: result.mode, startup: result.startup, cases: result.cases.map((c, i) => ({ id: `${item.kind}-${slug(item.name)}-${i + 1}`, ...c })) });
  }
  return { format: VECTOR_FORMAT, items: out, warnings };
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item';

/** ctx.buildMessage: the manager's own decoder (read path: codec counters are not touched). */
function withDecoder(ctx) {
  if (ctx.buildMessage) return ctx;
  const manager = ctx.mqttManager;
  if (!manager?.buildMessage) throw new ExportError('samples need the MQTT manager (message decoding)', { status: 500 });
  return {
    ...ctx,
    buildMessage: (brokerId, row) => manager.buildMessage(brokerId, row, { count: false }),
    resolveSparkplugNames: (brokerId, msg) => {
      const registry = manager.sparkplug?.get?.(brokerId);
      if (registry?.resolveMetricNames && Array.isArray(msg.sparkplug?.metrics)) registry.resolveMetricNames(msg.topic, msg.sparkplug.metrics);
    }
  };
}

module.exports = { buildVectors, describeText, describeBuffer, sampleBuffer, VECTOR_FORMAT, DEFAULT_SAMPLES, MAX_SAMPLES };
