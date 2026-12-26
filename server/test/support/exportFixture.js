'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const ProfileStore = require('../../services/profileStore');
const MqttManager = require('../../services/mqttManager');
const { matchFilter } = require('../../services/mqttMatch');

/**
 * Fixtures for the export tests: a real profile store in a temp directory and a message source
 * that decodes with the real MqttManager.buildMessage but reads "captured" messages from a list
 * instead of a broker connection.
 */

let manager = null;
function realManager() {
  if (!manager) manager = new MqttManager({ emit() {} });
  return manager;
}
function shutdown() {
  if (manager) manager.shutdown();
  manager = null;
}

/** captured: { '<brokerId>': [{ topic, payload (text | Buffer), qos?, retain?, ts? }] } (newest per topic wins). */
function captureManager(captured = {}) {
  const real = realManager();
  const rows = new Map();
  let ts = Date.UTC(2026, 0, 1, 12, 0, 0);
  for (const [brokerId, list] of Object.entries(captured)) {
    const byTopic = new Map();
    for (const m of list) {
      byTopic.set(m.topic, { topic: m.topic, buffer: Buffer.isBuffer(m.payload) ? m.payload : Buffer.from(String(m.payload), 'utf8'), qos: m.qos || 0, retain: Boolean(m.retain), ts: m.ts || (ts += 1000) });
    }
    rows.set(brokerId, byTopic);
  }
  return {
    buildMessage: (...args) => real.buildMessage(...args),
    getConnection: (id) => (rows.has(id) ? { id, status: 'connected', name: null } : null),
    getConnections: () => [],
    resolveSubscriptions: (brokerId, filters, { sampleLimit = 100 } = {}) => ({
      results: filters.map((f) => {
        const sample = [...(rows.get(brokerId)?.keys() || [])].filter((t) => matchFilter(f, t)).slice(0, sampleLimit).map((topic) => ({ topic }));
        return { sample, matchCount: sample.length };
      })
    }),
    stores: { get: (brokerId) => (rows.has(brokerId) ? { getLatest: (topic) => rows.get(brokerId).get(topic) || null } : undefined) }
  };
}

function tempStore(prefix = 'tc-export-') {
  return new ProfileStore(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const METER = {
  name: 'Meter 1',
  protocol: 'modbus-tcp',
  host: '10.0.0.5',
  tags: [
    { key: 'temp', address: 'holding:100', type: 'float32', unit: 'degC', description: 'Supply temperature', range: { min: 0, max: 200 } },
    { key: 'count', address: 'holding:103', type: 'uint16' }
  ]
};

/** A store with one broker, a pipeline, a model, an MQTT mapping and a contract on the output tree. */
function plantStore() {
  const profiles = tempStore();
  profiles.upsertBroker('b1', { name: 'Plant broker', host: 'broker.plant.example', port: 1883 });
  profiles.upsertIn('pipelines', 'p1', {
    name: 'Raw to UNS', enabled: true, source: { brokerId: 'b1', filter: 'plant/+/raw/#' },
    transforms: [{ type: 'repath', to: 'acme/{2}/{4-}' }, { type: 'scale', mul: 0.1 }, { type: 'envelope' }],
    target: { type: 'mqtt', brokerId: 'b1', qos: 1, retain: true }
  });
  profiles.upsertIn('models', 'm1', {
    name: 'Pump 7', enabled: true, target: { brokerId: 'b1', topic: 'acme/dallas/pump7', retain: true }, publishMode: 'on-change', intervalMs: 5000, envelope: true, staleMs: 60000,
    attributes: [{ name: 'temp', source: { brokerId: 'b1', topic: 'plant/a/raw/temp' } }, { name: 'rpm', source: { brokerId: 'b1', topic: 'plant/a/raw/motor', field: 'rpm' } }]
  });
  profiles.upsertIn('bindings', 'g1', {
    name: 'Filler', enabled: true,
    source: { type: 'mqtt', brokerId: 'b1', tags: [{ address: 'plant/a/raw/temp', name: 'temperature', unit: 'degC', scale: 0.1 }, { address: 'plant/a/raw/motor', name: 'rpm', field: 'rpm' }] },
    target: { mode: 'mqtt', brokerId: 'b1', assetPath: 'acme/dallas/line4/filler', format: 'envelope', retain: true }
  });
  profiles.upsertIn('contracts', 'c1', { name: 'UNS shape', brokerId: 'b1', filter: 'acme/#', schema: { type: 'object' }, enabled: true });
  return profiles;
}

const CAPTURED = { b1: [{ topic: 'plant/a/raw/temp', payload: '215' }, { topic: 'plant/a/raw/motor', payload: '{"rpm":1480,"load":0.62}' }, { topic: 'plant/b/raw/temp', payload: '198' }] };

module.exports = { realManager, shutdown, captureManager, tempStore, plantStore, METER, CAPTURED };
