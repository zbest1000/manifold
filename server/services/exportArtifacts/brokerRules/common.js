'use strict';

const mq = require('../../bindingMqtt');

/**
 * What every broker target shares: the checks that decide whether an item can be expressed as a
 * broker rule at all, and the vocabulary of the coverage report.
 *
 * Coverage of one item on one target:
 *   status  'full'     every step is translated; the rule behaves like Manifold for the inputs
 *                      listed under `inputs`, and publishes nothing for the inputs listed under
 *                      `refusedInputs`
 *           'partial'  a rule is emitted, labelled PARTIAL, with the missing steps listed; it is
 *                      emitted disabled where the target has such a switch
 *           'none'     no rule is emitted; `reasons` says why
 *   steps   [{ step, status: 'translated' | 'not-translated', detail }]
 *   differences  behaviour that is not a step and differs by nature (clock, coalescing, hop limit)
 */

const STATUS = { FULL: 'full', PARTIAL: 'partial', NONE: 'none' };

function none(item, reasons) {
  return { item: item.key, kind: item.kind, name: item.name, status: STATUS.NONE, steps: [], reasons, differences: [], inputs: [], refusedInputs: [], files: [] };
}

/** Reasons an item cannot be a per-message broker rule (empty array: it can be attempted). */
function blockers(item) {
  if (item.kind === 'model') {
    return ['A model merges the latest values of several topics into one object. That needs state kept between messages, which a per-message broker rule does not have.'];
  }
  if (item.kind === 'mapping') {
    const src = item.config.source?.type;
    const reasons = [];
    if (src !== 'mqtt' && src !== 'sparkplug') reasons.push(`The source is ${src === 'opcua' ? 'an OPC UA server' : 'a device read by Manifold'}, not MQTT. A broker rule only sees messages on the broker.`);
    reasons.push('A mapping reports by exception (it publishes a value only when it changed), keeps asset objects, and publishes status and metadata documents. All of these need state kept between messages.');
    return reasons;
  }
  const reasons = [];
  const r = item.config;
  if (item.redacted.length) {
    reasons.push(`The secret redaction blanked ${item.redacted.length} field(s) of this pipeline (${item.redacted.slice(0, 4).join(', ')}). A rule generated from the redacted definition would differ from what Manifold runs.`);
  }
  if (r.target?.type === 'historian') reasons.push('The target is a historian. A broker rule republishes to MQTT; writing to a historian needs a connector that is specific to the installation.');
  else if (r.target?.type !== 'mqtt') reasons.push('The pipeline has no MQTT target.');
  const filter = String(r.source?.filter || '');
  if (!filter || /["'\\]/.test(filter) || [...filter].some((c) => c.charCodeAt(0) < 32)) reasons.push('The source filter is empty or holds a quote, a backslash or a control character, which cannot be written safely into a rule.');
  return reasons;
}

/** Can the source filter match a topic Manifold treats as Sparkplug B (and decodes as protobuf)? */
function mayMatchSparkplug(filter) {
  if (mq.filtersOverlap(filter, 'spBv1.0/#')) return true;
  const segs = String(filter).split('/');
  return segs.some((s) => s === '+' || s === '#' || /^(N|D)(BIRTH|DEATH|DATA|CMD)$/.test(s));
}

/** The last repath template of a transform chain (each repath starts from the input topic again). */
function topicTemplate(transforms) {
  const repath = [...(transforms || [])].reverse().find((t) => t.type === 'repath');
  return repath ? String(repath.to || '{topic}') : '{topic}';
}

/** Template -> parts: [{ lit } | { seg: n } | { rest: n } | { topic: true }]. */
function templateParts(template) {
  const parts = [];
  const re = /\{topic\}|\{(\d+)-\}|\{(\d+)\}/g;
  let last = 0;
  let m;
  while ((m = re.exec(template))) {
    if (m.index > last) parts.push({ lit: template.slice(last, m.index) });
    if (m[0] === '{topic}') parts.push({ topic: true });
    else if (m[1] !== undefined) parts.push({ rest: Number(m[1]) });
    else parts.push({ seg: Number(m[2]) });
    last = m.index + m[0].length;
  }
  if (last < template.length) parts.push({ lit: template.slice(last) });
  return parts;
}

const DIFFERENCES = [
  'Manifold reads the broker through a coalescing intake: when a topic receives several messages within 100 ms it processes only the newest. A broker rule processes every message, so under bursts it publishes more messages than Manifold does. The last message per topic is the same.',
  'Manifold stops a message after 4 pipeline or mapping hops within 10 seconds (protection against loops through several pipelines). The rule has no such limit. The check that an output must not match the pipeline\'s own source filter is translated.',
  'Where a pipeline writes an arrival time (the `t` of an envelope when the input carries no timestamp), the rule writes the broker\'s clock, not the clock of the Manifold host.',
  'The rule assumes no Manifold payload codec is bound to the source topics. A codec decodes a binary payload before the pipeline sees it; a broker rule sees the bytes as published.'
];

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';

/** Unique file-name stems for a list of items: slug of the name, with a counter on collisions. */
function stems(items) {
  const used = new Map();
  const out = new Map();
  for (const item of items) {
    const base = slug(item.name);
    const n = (used.get(base) || 0) + 1;
    used.set(base, n);
    out.set(item.key, n === 1 ? base : `${base}-${n}`);
  }
  return out;
}

module.exports = { STATUS, none, blockers, mayMatchSparkplug, topicTemplate, templateParts, DIFFERENCES, slug, stems };
