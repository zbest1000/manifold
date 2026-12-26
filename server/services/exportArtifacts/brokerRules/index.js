'use strict';

const emqx = require('./emqx');
const hivemq = require('./hivemq');
const { stems } = require('./common');
const { ExportError } = require('../items');

/**
 * Broker rule targets. A target is { id, name, directory, verification, translate(item), files(translations, stemOf) }.
 * To add one, write a module with that shape and list it here.
 */
const TARGETS = new Map([emqx, hivemq].map((t) => [t.id, t]));

function listTargets() {
  return [...TARGETS.values()].map((t) => ({ id: t.id, name: t.name, verification: t.verification }));
}

function normalizeTargets(ids) {
  if (ids === undefined || ids === null) return [...TARGETS.keys()];
  if (!Array.isArray(ids)) throw new ExportError('brokerTargets must be an array of target ids');
  const out = [];
  for (const id of ids) {
    if (!TARGETS.has(id)) throw new ExportError(`unknown broker target "${String(id).slice(0, 40)}" (supported: ${[...TARGETS.keys()].join(', ')})`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Translate items for the given targets.
 * -> { coverage: [{ target, name, verification, items: [{ item, kind, name, status, steps, reasons, inputs, refusedInputs, differences }] }], files }
 */
function translate(items, targetIds) {
  const stemMap = stems(items);
  const stemOf = (key) => stemMap.get(key);
  const coverage = [];
  const files = [];
  for (const id of normalizeTargets(targetIds)) {
    const target = TARGETS.get(id);
    const translations = items.map((item) => target.translate(item));
    files.push(...target.files(translations, stemOf));
    coverage.push({
      target: target.id,
      name: target.name,
      verification: target.verification,
      items: translations.map((t) => ({ item: t.item, kind: t.kind, name: t.name, status: t.status, steps: t.steps, reasons: t.reasons, inputs: t.inputs, refusedInputs: t.refusedInputs, differences: t.differences }))
    });
  }
  files.push({ path: 'brokers/coverage.json', data: `${JSON.stringify({ format: 1, statuses: { full: 'every step translated', partial: 'emitted, with the steps marked not-translated missing', none: 'nothing emitted' }, targets: coverage }, null, 2)}\n` });
  return { coverage, files };
}

module.exports = { TARGETS, listTargets, normalizeTargets, translate };
