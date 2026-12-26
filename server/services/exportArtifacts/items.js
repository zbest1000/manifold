'use strict';

const { redactSecrets } = require('../secrets');
const bindingModel = require('../bindingModel');
const mq = require('../bindingMqtt');
const cx = require('../bindingContext');

/**
 * The pure core of the export: turn a selection of stored mappings, pipelines and models into
 * EXPORT ITEMS, the one description every artifact generator reads.
 *
 *   item = {
 *     kind: 'mapping' | 'pipeline' | 'model', collection, id, name, enabled,
 *     config,            the stored object with secrets removed (services/secrets.js)
 *     redacted: [path],  fields the redaction blanked (their names look like credentials)
 *     deps: [{ key, kind, id, field, role }]   what the item points at by id
 *     inputs:  [{ kind: 'mqtt', broker, filter|topic } | { kind: 'tags', sourceType, source, addresses }]
 *     outputs: [{ kind: 'mqtt', broker, address, parameters?, qos, retain, format, shape, summary }
 *              | { kind: 'historian', historian, summary } | { kind: 'sparkplug', ... }]
 *     tags:   rows of the tag list (one per published value)
 *     rules:  the rule in words, one sentence or short paragraph per step
 *     notes:  facts an implementer needs (state, timing, loop guard)
 *     sparkplug?: group / node / device / metric structure (Sparkplug B output only)
 *   }
 *
 * Nothing here does I/O or publishes. `ctx` = { profiles, mqttManager? } is read only.
 */

const KINDS = { mapping: 'bindings', pipeline: 'pipelines', model: 'models' };
const SELECTION_KEYS = { mappings: 'mapping', pipelines: 'pipeline', models: 'model' };
const MAX_ITEMS = 200;
const MAX_CHANNELS_PER_ITEM = 2000;

class ExportError extends Error {
  constructor(message, { status = 400, details, missing } = {}) {
    super(message);
    this.name = 'ExportError';
    this.status = status;
    if (details) this.details = details;
    if (missing) this.missing = missing;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;

/** Paths where the secret redaction changed `original` (a field blanked by name, a URL password stripped). */
function redactedPaths(original, redacted, path = '', out = []) {
  if (out.length >= 50 || original === redacted) return out;
  if (Array.isArray(original) && Array.isArray(redacted)) {
    original.forEach((v, i) => redactedPaths(v, redacted[i], `${path}[${i}]`, out));
  } else if (isPlainObject(original) && isPlainObject(redacted)) {
    for (const [k, v] of Object.entries(original)) redactedPaths(v, redacted[k], path ? `${path}.${k}` : k, out);
  } else if (JSON.stringify(original) !== JSON.stringify(redacted)) {
    out.push(path || '(whole item)');
  }
  return out;
}

// ---- names of the things items point at -------------------------------------------

function brokerName(ctx, id) {
  return ctx.profiles?.getBroker?.(id)?.config?.name || ctx.mqttManager?.getConnection?.(id)?.name || null;
}

function describeDependency(ctx, kind, id) {
  const p = ctx.profiles;
  if (kind === 'broker') return { name: brokerName(ctx, id), exists: Boolean(p?.getBroker?.(id) || ctx.mqttManager?.getConnection?.(id)) };
  if (kind === 'historian') {
    const h = p?.getIn?.('historians', id);
    return { name: h?.name || null, type: h?.type || null, exists: Boolean(h) };
  }
  if (kind === 'device') {
    const d = p?.getIn?.('devices', id);
    return { name: d?.name || null, type: d?.protocol || null, exists: Boolean(d) };
  }
  if (kind === 'deviceProfile') {
    const d = p?.getIn?.('deviceProfiles', id);
    return { name: d?.name || null, type: d?.protocol || null, exists: Boolean(d) };
  }
  if (kind === 'opcua') {
    const c = (p?.opcuaEndpoints?.() || []).find((e) => e.id === id);
    return { name: c?.name || null, exists: Boolean(c) };
  }
  return { name: null, exists: false };
}

const DEP_LABEL = { broker: 'MQTT broker', historian: 'historian', device: 'device', deviceProfile: 'device profile', opcua: 'OPC UA connection' };

/** Every reference of an item, one entry per connection: [{ key, kind, id, field, role }]. */
function depsOf(kind, config) {
  const map = new Map();
  const add = (depKind, id, field, role) => {
    if (id === undefined || id === null || id === '') return;
    const key = `${depKind}:${id}`;
    const d = map.get(key);
    if (!d) map.set(key, { key, kind: depKind, id: String(id), field, role });
    else {
      if (!d.field.split(', ').includes(field)) d.field = `${d.field}, ${field}`;
      if (d.role !== role && d.role !== 'source and target') d.role = 'source and target';
    }
  };
  if (kind === 'pipeline') {
    add('broker', config.source?.brokerId, 'source.brokerId', 'source');
    if (config.target?.type === 'mqtt') add('broker', config.target.brokerId, 'target.brokerId', 'target');
    if (config.target?.type === 'historian') add('historian', config.target.historianId, 'target.historianId', 'target');
  } else if (kind === 'model') {
    add('broker', config.target?.brokerId, 'target.brokerId', 'target');
    (Array.isArray(config.attributes) ? config.attributes : []).forEach((a, i) => add('broker', a?.source?.brokerId, `attributes[${i}].source.brokerId`, 'source'));
  } else if (kind === 'mapping') {
    const src = config.source || {};
    add('broker', src.brokerId, 'source.brokerId', 'source');
    if (src.type === 'device') add('device', src.deviceId, 'source.deviceId', 'source');
    if (src.type === 'device-profile') add('deviceProfile', src.profileId, 'source.profileId', 'source');
    if (src.type === 'opcua') add('opcua', src.connectionId, 'source.connectionId', 'source');
    add('broker', config.target?.brokerId, 'target.brokerId', 'target');
    add('historian', config.target?.historian?.historianId, 'target.historian.historianId', 'target');
    if (isPlainObject(config.target?.assetPaths)) {
      for (const deviceId of Object.keys(config.target.assetPaths)) add('device', deviceId, 'target.assetPaths', 'source');
    }
  }
  return [...map.values()];
}

// ---- topic templates ----------------------------------------------------------------

/** MQTT filter -> a channel address with named parameters (+ -> {levelN}, # -> {rest}). */
function filterToAddress(filter) {
  const parameters = {};
  const address = String(filter)
    .split('/')
    .map((seg, i) => {
      if (seg === '+') {
        parameters[`level${i + 1}`] = { description: `Topic level ${i + 1} (one level, any value).` };
        return `{level${i + 1}}`;
      }
      if (seg === '#') {
        parameters.rest = { description: `Topic level ${i + 1} and every level after it (may be empty).` };
        return '{rest}';
      }
      return seg;
    })
    .join('/');
  return { address, parameters };
}

/** A repath template ({1}, {2-}, {topic}) -> channel address with named parameters. */
function templateToAddress(template) {
  const parameters = {};
  const address = String(template)
    .replace(/\{topic\}/g, () => {
      parameters.sourceTopic = { description: 'The whole input topic.' };
      return '{sourceTopic}';
    })
    .replace(/\{(\d+)-\}/g, (_, n) => {
      parameters[`levels${n}plus`] = { description: `Level ${n} of the input topic and every level after it, joined with "/".` };
      return `{levels${n}plus}`;
    })
    .replace(/\{(\d+)\}/g, (_, n) => {
      parameters[`level${n}`] = { description: `Level ${n} of the input topic (counted from 1).` };
      return `{level${n}}`;
    });
  return { address, parameters };
}

/** A repath template as an MQTT filter that covers every topic it can produce. */
function templateToFilter(template) {
  const segs = String(template).split('/');
  const out = [];
  for (const seg of segs) {
    if (/\{topic\}|\{\d+-\}/.test(seg)) {
      out.push('#');
      break;
    }
    out.push(/\{\d+\}/.test(seg) ? '+' : seg);
  }
  return out.join('/');
}

// ---- payload shapes -------------------------------------------------------------------

/** Normalised data type -> JSON Schema of a bare value. */
function valueSchema(type) {
  const t = String(type || '').toLowerCase();
  if (!t || t === 'unknown') return {};
  if (/bool|bit/.test(t)) return { type: 'boolean' };
  if (/string|char/.test(t)) return { type: 'string' };
  if (/float|double|real|number/.test(t)) return { type: 'number' };
  if (/int|word|byte|long|short/.test(t)) return { type: 'integer' };
  return {};
}

const QUALITY_SCHEMA = { type: 'integer', enum: [0, 64, 192], description: 'Quality on the OPC scale: 192 good, 64 uncertain, 0 bad.' };
const TIME_SCHEMA = { type: 'integer', description: 'Timestamp in milliseconds since the Unix epoch (UTC). The source timestamp when the source supplies one, else the time the value was read.' };

function typeOfTag(tag) {
  if (tag.labels && tag.statesMode === 'replace') return 'string';
  return tag.outType || tag.meta?.type || null;
}

function fieldSchema(field, tag) {
  switch (field) {
    case 'v':
      return { ...valueSchema(tag ? typeOfTag(tag) : null), description: 'The value. null with quality 0 when the value could not be read or converted.' };
    case 't':
      return TIME_SCHEMA;
    case 'q':
      return QUALITY_SCHEMA;
    case 'u':
      return { type: 'string', description: 'Engineering unit.' };
    case 'name':
      return { type: 'string', description: 'The published name of the tag.' };
    case 'src':
      return { type: 'string', description: 'The source address of the tag.' };
    case 'ctx':
      return { type: 'object', description: 'Context of the asset and the tag (key and string value).', additionalProperties: { type: 'string' } };
    default:
      return {};
  }
}

/** JSON Schema of a {v,t,q,...} envelope or an object member for one tag. */
function fieldsSchema(fields, tag, title) {
  const properties = {};
  for (const f of fields) properties[f] = fieldSchema(f, tag);
  if (tag?.labels && tag.statesMode !== 'replace' && fields.includes('v')) properties.label = { type: 'string', description: 'State label of the value, when the value has one.' };
  properties.reason = { type: 'string', description: 'Present only with quality 0: why the value could not be produced.' };
  const required = fields.filter((f) => f === 'v' || f === 'q' || f === 't');
  return { type: 'object', ...(title ? { title } : {}), properties, required };
}

const STATUS_SCHEMA = {
  type: 'object',
  title: 'Asset status document',
  description: 'Retained. Says whether the source of the asset is reachable.',
  properties: {
    online: { type: 'boolean' },
    since: { type: 'integer', description: 'Milliseconds since the Unix epoch of the last change of `online`.' },
    reason: { type: ['string', 'null'] }
  },
  required: ['online', 'since']
};

const META_SCHEMA = {
  type: 'object',
  title: 'Asset metadata document',
  description: 'Retained. Describes every property published under the asset path.',
  properties: {
    context: { type: 'object', additionalProperties: { type: 'string' } },
    properties: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          unit: { type: 'string' },
          description: { type: 'string' },
          range: { type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' } } },
          scale: { type: 'number' },
          offset: { type: 'number' },
          dataType: { type: 'string' },
          precision: { type: 'integer' },
          displayName: { type: 'string' },
          limits: { type: 'object' },
          states: { type: 'object' },
          statesMode: { type: 'string' },
          context: { type: 'object' },
          source: { type: 'object' }
        }
      }
    },
    updatedAt: { type: 'integer', description: 'Milliseconds since the Unix epoch of the publish.' }
  },
  required: ['properties', 'updatedAt']
};

// ---- pipelines --------------------------------------------------------------------------

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** One sentence per transform step: [{ index, type, text }]. */
function describeTransforms(transforms) {
  return (transforms || []).map((t, index) => {
    let text;
    switch (t.type) {
      case 'repath':
        text = `The output topic is ${code(t.to || '{topic}')}. ${code('{n}')} stands for level n of the input topic (counted from 1, empty when the topic has fewer levels), ${code('{n-}')} for level n and every level after it, ${code('{topic}')} for the whole input topic.`;
        break;
      case 'pick':
        text = Array.isArray(t.fields)
          ? `Only the fields ${t.fields.map(code).join(', ')} are kept, in this order, and only those the payload has. A payload that is not a JSON object passes unchanged.`
          : 'No field list is set, so the step changes nothing.';
        break;
      case 'rename':
        text = isPlainObject(t.map) && Object.keys(t.map).length
          ? `Fields are renamed: ${Object.entries(t.map).map(([a, b]) => `${code(a)} to ${code(b)}`).join(', ')}. Other fields keep their names. A payload that is not a JSON object passes unchanged.`
          : 'No rename map is set, so the step changes nothing.';
        break;
      case 'set':
        text = isPlainObject(t.values)
          ? `These fields are added, replacing a field of the same name: ${Object.entries(t.values).map(([k, v]) => `${code(k)} = ${code(JSON.stringify(v))}`).join(', ')}. A payload that is not a JSON object is first wrapped as ${code('{"value": <payload>}')}.`
          : 'No values are set, so the step changes nothing.';
        break;
      case 'scale': {
        const mul = num(t.mul, 1);
        const add = num(t.add, 0);
        const what = t.field ? `Field ${code(t.field)}` : 'The value';
        text = `${what} is multiplied by ${mul}${add ? ` and ${add} is added` : ''} (result = value x ${mul} + ${add}). ${t.field ? 'A payload that is not a JSON object, or a field that is not numeric, is left unchanged.' : 'A payload that is not numeric is left unchanged.'}`;
        break;
      }
      case 'numeric':
        text = `${t.field ? `Field ${code(t.field)} of the payload` : 'The payload'} is converted to a number and becomes the whole payload. A message whose value is not a finite number is dropped.`;
        break;
      case 'sparkplugFlatten':
        text = 'A Sparkplug B payload is replaced by one JSON object with a key per metric name and the metric value as its value (null for a metric declared null). Other payloads pass unchanged.';
        break;
      case 'envelope':
        text = `The payload is wrapped as ${code('{"v": <payload>, "t": <ms>, "q": <quality>}')}. ${code('t')} is the source timestamp in milliseconds when the input carried a plausible one (a ${code('{v,t,q}')} envelope or a Sparkplug timestamp), else the arrival time. ${code('q')} is the quality the input carried (0, 64 or 192), else 192; it is 0 when a Sparkplug payload could not be decoded.`;
        break;
      default:
        text = `Unknown step type ${code(t.type)}: Manifold passes the message through unchanged.`;
    }
    return { index, type: t.type, text };
  });
}

/** Payload format of a pipeline's output, from its transform chain alone. */
function pipelineOutputShape(transforms) {
  let shape = { format: 'passthrough', schema: {}, description: 'The input payload, re-serialised: a JSON payload is written as compact JSON, any other payload as the same text.' };
  for (const t of transforms || []) {
    if (t.type === 'numeric') shape = { format: 'plain', schema: { type: 'number' }, description: 'A bare number.' };
    else if (t.type === 'envelope') {
      shape = {
        format: 'envelope',
        schema: { type: 'object', properties: { v: shape.schema || {}, t: TIME_SCHEMA, q: QUALITY_SCHEMA }, required: ['v', 't', 'q'], additionalProperties: false },
        description: 'A value, timestamp and quality envelope.'
      };
    } else if (t.type === 'set' && isPlainObject(t.values)) {
      const properties = { ...(shape.schema?.properties || {}) };
      for (const [k, v] of Object.entries(t.values)) properties[k] = { const: v };
      shape = { format: 'json', schema: { type: 'object', properties, required: Object.keys(t.values) }, description: 'A JSON object.' };
    } else if (t.type === 'sparkplugFlatten') {
      shape = { format: 'json', schema: { type: 'object', description: 'One key per Sparkplug metric name.' }, description: 'A JSON object with one key per metric.' };
    } else if (t.type === 'pick' && Array.isArray(t.fields)) {
      const properties = {};
      for (const f of t.fields) properties[f] = shape.schema?.properties?.[f] || {};
      shape = { format: 'json', schema: { type: 'object', properties, additionalProperties: false }, description: 'A JSON object.' };
    }
  }
  return shape;
}

function pipelineItem(base, ctx) {
  const r = base.config;
  const transforms = Array.isArray(r.transforms) ? r.transforms : [];
  const repath = [...transforms].reverse().find((t) => t.type === 'repath');
  const template = repath ? String(repath.to || '{topic}') : '{topic}';
  const target = r.target || {};
  const shape = pipelineOutputShape(transforms);
  const src = { kind: 'mqtt', broker: `broker:${r.source?.brokerId}`, filter: String(r.source?.filter || '') };
  const out = repath ? templateToAddress(template) : filterToAddress(src.filter);
  const steps = describeTransforms(transforms);
  const rules = [
    `Every message on broker ${depName(ctx, 'broker', r.source?.brokerId)} whose topic matches the filter ${code(src.filter)} is processed.`,
    ...steps.map((s) => `Step ${s.index + 1} (${s.type}). ${s.text}`),
    ...(transforms.length ? [] : ['There are no transform steps: topic and payload pass unchanged.'])
  ];
  const outputs = [];
  if (target.type === 'mqtt') {
    rules.push(`The result is published to broker ${depName(ctx, 'broker', target.brokerId)} on the output topic with QoS ${target.qos || 0}${target.retain ? ', retained' : ', not retained'}. A JSON payload is written as compact JSON; a text payload is written as it is.`);
    outputs.push({
      kind: 'mqtt', broker: `broker:${target.brokerId}`, address: out.address, parameters: out.parameters, pattern: Object.keys(out.parameters).length > 0,
      filter: repath ? templateToFilter(template) : src.filter, qos: target.qos || 0, retain: Boolean(target.retain), format: shape.format, schema: shape.schema,
      summary: `Output of pipeline ${base.name}. ${shape.description}`
    });
  } else if (target.type === 'historian') {
    rules.push(`The result is written to historian ${depName(ctx, 'historian', target.historianId)} as one point: tag = the output topic, value = the output payload, time = the source timestamp when the input carried one (else the arrival time), quality = the input's quality (else 192). Nothing is published to MQTT.`);
    outputs.push({ kind: 'historian', historian: `historian:${target.historianId}`, tagPattern: out.address, summary: `Output of pipeline ${base.name}, one historian point per message.` });
  }
  const notes = [
    'Each input message is handled on its own: the pipeline keeps no state between messages.',
    'Manifold reads the broker through a coalescing intake: when a topic receives several messages within 100 ms, only the newest is processed. An implementation that processes every message produces a superset of these outputs.',
    target.type === 'mqtt'
      ? 'Loop guard: a result whose output topic matches the pipeline\'s own source filter on the same broker is not published. A message that has already passed through more than 4 pipeline or mapping hops within 10 seconds is not published either.'
      : null
  ].filter(Boolean);
  const scale = transforms.filter((t) => t.type === 'scale');
  const tags = [
    {
      outputTopic: out.address,
      topicIsPattern: Object.keys(out.parameters).length > 0,
      source: `mqtt ${src.filter}`,
      payloadFormat: target.type === 'historian' ? 'historian point' : shape.format,
      dataType: shape.schema?.type === 'number' ? 'number' : shape.format === 'envelope' ? 'object {v,t,q}' : '',
      unit: '',
      scale: scale.length === 1 ? num(scale[0].mul, 1) : scale.length ? 'see specification' : '',
      offset: scale.length === 1 ? num(scale[0].add, 0) : '',
      description: base.name,
      quality: shape.format === 'envelope' ? 'field q' : 'not carried',
      timestamp: shape.format === 'envelope' ? 'field t (ms since epoch)' : 'not carried',
      retain: target.type === 'mqtt' ? Boolean(target.retain) : '',
      qos: target.type === 'mqtt' ? target.qos || 0 : ''
    }
  ];
  return { ...base, inputs: [src], outputs, tags, rules, steps, notes, vectorMode: 'independent' };
}

// ---- models -----------------------------------------------------------------------------

function modelItem(base, ctx) {
  const m = base.config;
  const target = m.target || {};
  const attrs = Array.isArray(m.attributes) ? m.attributes : [];
  const envelope = Boolean(m.envelope);
  const staleMs = Number(m.staleMs) > 0 ? Number(m.staleMs) : 60_000;
  const interval = m.publishMode === 'interval';
  const intervalMs = Math.max(500, Number(m.intervalMs) || 5000);
  const inputs = attrs.map((a) => ({ kind: 'mqtt', broker: `broker:${a.source?.brokerId}`, topic: String(a.source?.topic || ''), attribute: a.name, field: a.source?.field || null }));
  const properties = { _ts: { type: 'string', format: 'date-time', description: 'Time of the publish (ISO 8601, UTC).' } };
  for (const a of attrs) {
    properties[a.name] = envelope
      ? { type: 'object', properties: { v: {}, t: { type: ['integer', 'null'], description: 'When the value arrived, in milliseconds since the Unix epoch; null when no value has arrived.' }, q: QUALITY_SCHEMA }, required: ['v', 't', 'q'] }
      : { description: `Latest value of ${a.source?.topic}${a.source?.field ? `, field ${a.source.field}` : ''}; null until one has arrived.` };
  }
  const schema = { type: 'object', title: `Model ${base.name}`, properties, required: ['_ts', ...attrs.map((a) => a.name)] };
  const rules = [
    `The model keeps the latest value of each attribute and publishes them together as one JSON object on ${code(target.topic)} (broker ${depName(ctx, 'broker', target.brokerId)}${target.retain ? ', retained' : ', not retained'}, QoS 0).`,
    ...attrs.map((a) => `Attribute ${code(a.name)} takes ${a.source?.field ? `field ${code(a.source.field)} of the payload` : 'the whole payload'} of topic ${code(a.source?.topic)} on broker ${depName(ctx, 'broker', a.source?.brokerId)}.`),
    envelope
      ? `Each attribute is published as ${code('{"v": value, "t": arrival time in ms, "q": quality}')}: q is 192 for a value that arrived within the last ${staleMs} ms, 64 for an older one and 0 (with v and t null) for an attribute that has not received a value.`
      : 'Each attribute is published as its bare value; an attribute that has not received a value is null.',
    `The object also carries ${code('_ts')}, the time of the publish in ISO 8601.`,
    interval
      ? `The object is published every ${intervalMs} ms, changed or not, once at least one attribute has a value.`
      : 'The object is published 200 ms after the last change of any attribute, so a burst that updates several attributes produces one object.'
  ];
  const notes = [
    'A model is stateful: an output depends on every input seen since the model started, not on one message. It cannot be built from per-message rules alone.',
    'Loop guard: a model whose attribute reads the model\'s own output topic publishes nothing.'
  ];
  const tags = attrs.map((a) => ({
    outputTopic: target.topic,
    topicIsPattern: false,
    member: a.name,
    source: `mqtt ${a.source?.topic}${a.source?.field ? ` field ${a.source.field}` : ''}`,
    payloadFormat: envelope ? 'object member {v,t,q}' : 'object member',
    dataType: '',
    unit: '',
    scale: '',
    offset: '',
    description: `Attribute ${a.name} of model ${base.name}`,
    quality: envelope ? 'member field q (192 fresh, 64 stale, 0 never seen)' : 'not carried',
    timestamp: envelope ? 'member field t (arrival time, ms since epoch); _ts (publish time)' : '_ts (publish time)',
    retain: Boolean(target.retain),
    qos: 0
  }));
  const outputs = [
    {
      kind: 'mqtt', broker: `broker:${target.brokerId}`, address: String(target.topic || ''), pattern: false, filter: String(target.topic || ''), qos: 0, retain: Boolean(target.retain),
      format: 'object', schema, summary: `Model ${base.name}: one object merged from ${attrs.length} source topic${attrs.length === 1 ? '' : 's'}.`
    }
  ];
  return { ...base, inputs, outputs, tags, rules, steps: [], notes, vectorMode: 'sequence' };
}

// ---- mappings -----------------------------------------------------------------------------

const SOURCE_WORDS = {
  device: 'a device read by a Manifold driver',
  'device-profile': 'every device that uses a device profile',
  opcua: 'nodes of an OPC UA server',
  sparkplug: 'the metrics of a Sparkplug B edge node or device',
  mqtt: 'MQTT topics',
  iot: 'an IoT device detected on an MQTT broker'
};

function describeSource(config, ctx) {
  const s = config.source || {};
  switch (s.type) {
    case 'device':
      return `device ${depName(ctx, 'device', s.deviceId)}`;
    case 'device-profile':
      return `every device that uses device profile ${depName(ctx, 'deviceProfile', s.profileId)}`;
    case 'opcua':
      return `OPC UA connection ${depName(ctx, 'opcua', s.connectionId)}`;
    case 'sparkplug':
      return `Sparkplug B group ${code(s.group)}, edge node ${code(s.edge)}${s.device ? `, device ${code(s.device)}` : ''} on broker ${depName(ctx, 'broker', s.brokerId)}`;
    case 'mqtt':
      return s.tags === 'all' ? `topics matching ${code(s.filter)} on broker ${depName(ctx, 'broker', s.brokerId)}` : `listed topics on broker ${depName(ctx, 'broker', s.brokerId)}`;
    case 'iot':
      return `IoT device ${code(s.deviceId)} on broker ${depName(ctx, 'broker', s.brokerId)}`;
    default:
      return 'an unknown source';
  }
}

function depName(ctx, kind, id) {
  const d = describeDependency(ctx, kind, id);
  return d.name ? `"${d.name}"` : code(id);
}

function sourceAddressOf(config, unit, tag) {
  const t = config.source?.type;
  if (t === 'mqtt') return `mqtt ${tag.address}${tag.field ? ` field ${tag.field}` : ''}`;
  if (t === 'opcua') return `opcua ${tag.address}`;
  if (t === 'iot') return `iot ${config.source.deviceId} ${tag.address}`;
  return `device ${unit.deviceId ?? unit.sourceId} ${tag.address}`;
}

function limitsText(limits) {
  if (!isPlainObject(limits)) return '';
  return ['lolo', 'lo', 'hi', 'hihi'].filter((k) => Number.isFinite(limits[k])).map((k) => `${k}=${limits[k]}`).join(' ');
}

function mappingItem(base, ctx) {
  const b = { ...base.config, id: base.id };
  const target = b.target || {};
  const src = b.source || {};
  const warnings = [];
  let units = [];
  try {
    units = bindingModel.expandUnits(b, ctx.profiles);
  } catch (error) {
    warnings.push(`The mapping could not be expanded: ${error.message}`);
  }
  const layout = bindingModel.layoutOf(b);
  const fp = bindingModel.fieldPlan(b);
  const envFields = fp.env || [...cx.DEFAULT_FIELDS];
  const memberFields = fp.member || [...cx.DEFAULT_MEMBER_FIELDS];
  const deadband = bindingModel.deadbandOf(b);
  const heartbeat = Number(b.rbe?.heartbeatMs) > 0 ? Number(b.rbe.heartbeatMs) : null;
  const outputs = [];
  const tags = [];
  const inputs = [];
  const sparkplug = target.mode === 'sparkplug' ? { group: target.group, node: target.edge, broker: `broker:${target.brokerId}`, devices: [] } : null;
  const pushOutput = (o) => {
    if (outputs.length < MAX_CHANNELS_PER_ITEM) outputs.push(o);
    else if (outputs.length === MAX_CHANNELS_PER_ITEM) warnings.push(`The mapping has more than ${MAX_CHANNELS_PER_ITEM} output topics; the channel list is cut there. The tag list is complete.`);
  };
  const qos = target.qos || 0;
  const retain = Boolean(target.retain);
  const broker = `broker:${target.brokerId}`;

  // Inputs.
  if (src.type === 'mqtt') {
    if (src.tags === 'all') inputs.push({ kind: 'mqtt', broker: `broker:${src.brokerId}`, filter: String(src.filter || '') });
    else for (const e of bindingModel.tagEntries(src)) inputs.push({ kind: 'mqtt', broker: `broker:${src.brokerId}`, topic: String(e.address), field: e.field || src.field || null });
  } else if (src.type === 'sparkplug') {
    inputs.push({ kind: 'mqtt', broker: `broker:${src.brokerId}`, filter: `spBv1.0/${src.group}/+/${src.edge}/#`, sparkplug: true });
  } else {
    inputs.push({ kind: 'tags', sourceType: src.type, source: describeSource(b, ctx) });
  }

  for (const unit of units) {
    if (unit.error) {
      warnings.push(`${unit.id}: ${unit.error}`);
      continue;
    }
    if (target.mode === 'sparkplug') {
      const metrics = unit.tags.map((t) => ({
        name: t.name,
        datatype: sparkplugDatatype(typeOfTag(t)),
        properties: bindingModel.sparkplugProps(t.meta, t) || {},
        source: sourceAddressOf(b, unit, t)
      }));
      sparkplug.devices.push({ device: unit.spDevice, metrics, metricsKnown: src.type !== 'sparkplug' });
      for (const t of unit.tags) {
        tags.push(tagRow({ b, unit, tag: t, outputTopic: `spBv1.0/${target.group}/DDATA/${target.edge}/${unit.spDevice}`, member: t.name, payloadFormat: 'Sparkplug B metric', quality: 'not carried per metric', timestamp: 'metric timestamp (ms since epoch)', retain: false, qos: 0, deadband }));
      }
      continue;
    }
    if (target.statusTopic !== false) {
      pushOutput({ kind: 'mqtt', broker, address: bindingModel.statusTopicOf(unit), pattern: false, qos: 1, retain: true, format: 'status', schema: STATUS_SCHEMA, schemaName: 'asset-status', summary: 'Whether the source of this asset is reachable.' });
    }
    if (target.metaTopic !== false && (unit.tags.length || unit.mqtt?.filter)) {
      pushOutput({ kind: 'mqtt', broker, address: bindingModel.metaTopicOf(unit), pattern: false, qos: 1, retain: true, format: 'meta', schema: META_SCHEMA, schemaName: 'asset-meta', summary: 'Type, unit, description, range and source of every property of this asset.' });
    }
    if (layout === 'object-per-asset') {
      const members = {};
      for (const t of unit.tags) members[bindingModel.nameKey(unit, t.name)] = fieldsSchema(memberFields, t);
      pushOutput({
        kind: 'mqtt', broker, address: bindingModel.objectTopicOf(unit), pattern: false, qos, retain, format: 'object',
        schema: {
          type: 'object', title: `Asset object ${bindingModel.objectTopicOf(unit)}`,
          properties: { t: { ...TIME_SCHEMA, description: 'Timestamp of the newest member, in milliseconds since the Unix epoch.' }, values: { type: 'object', properties: members, ...(unit.mqtt?.filter ? { additionalProperties: fieldsSchema(memberFields, null) } : {}) } },
          required: ['t', 'values']
        },
        summary: `Every property of the asset in one object (${unit.tags.length} member${unit.tags.length === 1 ? '' : 's'}).`
      });
      for (const t of unit.tags) {
        tags.push(tagRow({ b, unit, tag: t, outputTopic: bindingModel.objectTopicOf(unit), member: bindingModel.nameKey(unit, t.name), payloadFormat: `object member {${memberFields.join(',')}}`, quality: memberFields.includes('q') ? 'member field q' : 'not carried', timestamp: memberFields.includes('t') ? 'member field t; object field t (newest member)' : 'object field t (newest member)', retain, qos, deadband }));
      }
    } else {
      const envelope = target.format === 'envelope';
      for (const t of unit.tags) {
        const topic = bindingModel.valueTopicOf(unit, t.name);
        pushOutput({
          kind: 'mqtt', broker, address: topic, pattern: false, qos, retain, format: envelope ? 'envelope' : 'plain',
          schema: envelope ? fieldsSchema(envFields, t) : valueSchema(typeOfTag(t)),
          summary: [t.displayName || t.name, t.meta?.unit ? `(${t.meta.unit})` : null, t.meta?.description || null].filter(Boolean).join(' ')
        });
        tags.push(tagRow({ b, unit, tag: t, outputTopic: topic, payloadFormat: envelope ? `envelope {${envFields.join(',')}}` : 'plain value', quality: envelope && envFields.includes('q') ? 'field q' : 'not carried', timestamp: envelope && envFields.includes('t') ? 'field t (ms since epoch)' : 'not carried', retain, qos, deadband }));
      }
      // Names only known at run time: a filter with no topic seen yet, or Sparkplug metrics.
      if (unit.mqtt?.filter || src.type === 'sparkplug') {
        const base2 = unit.base ? `${unit.base}/{name}` : String(unit.template || 'uns/{name}').includes('{name}') ? String(unit.template) : `${String(unit.template).replace(/\/+$/, '')}/{name}`;
        tags.push({
          outputTopic: base2, topicIsPattern: true, member: '', source: src.type === 'sparkplug' ? `sparkplug ${src.group}/${src.edge}${src.device ? `/${src.device}` : ''} (every metric)` : `mqtt ${unit.mqtt?.filter || src.filter}`,
          payloadFormat: envelope ? `envelope {${envFields.join(',')}}` : 'plain value', dataType: '', unit: '', scale: '', offset: '',
          description: 'One topic per source name; names are known at run time', quality: envelope && envFields.includes('q') ? 'field q' : 'not carried',
          timestamp: envelope && envFields.includes('t') ? 'field t (ms since epoch)' : 'not carried', retain, qos
        });
        pushOutput({
          kind: 'mqtt', broker, address: base2, pattern: true, filter: base2.replace(/\{name\}.*$/, '#'), qos, retain, format: envelope ? 'envelope' : 'plain',
          parameters: { name: { description: src.type === 'sparkplug' ? 'The Sparkplug metric name.' : 'The levels of the source topic below the literal start of the filter.' } },
          schema: envelope ? fieldsSchema(envFields, null) : {},
          summary: src.type === 'sparkplug' ? 'One topic per metric; metric names are known only at run time.' : 'One topic per source topic that matches the filter, including topics that appear later.'
        });
      }
    }
  }

  const rules = [];
  rules.push(`The mapping reads ${describeSource(b, ctx)} (${SOURCE_WORDS[src.type] || 'a source'}).`);
  if (target.mode === 'sparkplug') {
    rules.push(`It publishes Sparkplug B on broker ${depName(ctx, 'broker', target.brokerId)} as group ${code(target.group)}, edge node ${code(target.edge)}. Each asset is one Sparkplug device; each tag is one metric. NBIRTH and DBIRTH declare the metrics with their datatypes and properties, DDATA carries changed values, DDEATH is sent when the source goes offline.`);
  } else if (layout === 'object-per-asset') {
    rules.push(`It publishes one JSON object per asset on broker ${depName(ctx, 'broker', target.brokerId)}, to the asset path itself: ${code('{"t": <newest member time>, "values": {"<name>": {…}}}')}. Each member carries ${memberFields.map(code).join(', ')}. The object is published when any member changed (after one batch of source values) and holds every member seen so far. QoS ${qos}${retain ? ', retained' : ', not retained'}.`);
  } else if (target.format === 'envelope') {
    rules.push(`It publishes one topic per tag on broker ${depName(ctx, 'broker', target.brokerId)}: ${code('<asset path>/<name>')}. The payload is a JSON envelope with the fields ${envFields.map(code).join(', ')} (v value, t timestamp in ms, q quality 0/64/192, u unit). QoS ${qos}${retain ? ', retained' : ', not retained'}.`);
  } else {
    rules.push(`It publishes one topic per tag on broker ${depName(ctx, 'broker', target.brokerId)}: ${code('<asset path>/<name>')}. The payload is the bare value (a number, true/false, or text). Plain payloads carry no quality and no timestamp. QoS ${qos}${retain ? ', retained' : ', not retained'}.`);
  }
  rules.push('Per tag, in this order: the raw value is multiplied by the scale and the offset is added (when set), it is converted to the data type (when set), and it is rounded to the precision or replaced by its state label for publishing (when set). A value that cannot be converted is published as null with quality 0 and a reason (envelope and object payloads) or not published at all (plain payloads).');
  rules.push(
    `Report by exception: a value is published when it differs from the last published value${deadband ? `, by at least the deadband (${deadband.type === 'percent' ? `${deadband.value} % of the tag's range, or of the last published value when the tag has no range` : deadband.value})` : ''}, or when its quality changed (envelope and object payloads). A repeated value is not published${heartbeat ? `, except every ${heartbeat} ms as a heartbeat` : ''}.`
  );
  if (target.mode === 'mqtt') {
    const docs = [];
    if (target.statusTopic !== false) docs.push(`${code('<asset path>/_status')} (retained, QoS 1): ${code('{"online", "since", "reason"}')}, published when the source goes online or offline`);
    if (target.metaTopic !== false) docs.push(`${code('<asset path>/_meta')} (retained, QoS 1): type, unit, description, range and source of every property, published at start and when it changes`);
    if (docs.length) rules.push(`Besides the values it publishes ${docs.join('; and ')}.`);
    rules.push('When the source goes offline every known tag is published once with quality 0 (envelope and object payloads).');
  }
  if (target.historian?.historianId) rules.push(`Every published sample is also written to historian ${depName(ctx, 'historian', target.historian.historianId)} (tag = the value topic, with time, value and quality).`);
  const notes = ['A mapping is stateful: report by exception and the object layout depend on the values published before. Apply the sample inputs in order, starting from an empty state.'];
  if (src.type === 'mqtt') notes.push('MQTT-topic sources go through the coalescing intake: when a topic receives several messages within 100 ms, only the newest is read.');
  return { ...base, inputs, outputs, tags, rules, steps: [], notes, sparkplug, warnings: [...(base.warnings || []), ...warnings], units: units.filter((u) => !u.error).length, vectorMode: 'sequence' };
}

function tagRow({ b, unit, tag, outputTopic, member, payloadFormat, quality, timestamp, retain, qos, deadband }) {
  const db = tag.deadband !== undefined ? tag.deadband : deadband;
  return {
    outputTopic,
    topicIsPattern: false,
    member: member || '',
    source: sourceAddressOf(b, unit, tag),
    payloadFormat,
    dataType: typeOfTag(tag) || '',
    unit: tag.meta?.unit || '',
    scale: tag.transform?.scale ?? '',
    offset: tag.transform?.offset ?? '',
    precision: tag.precision ?? '',
    limits: limitsText(tag.limits),
    rangeMin: tag.meta?.range?.min ?? '',
    rangeMax: tag.meta?.range?.max ?? '',
    deadband: db ? `${db.value}${db.type === 'percent' ? ' %' : ''}` : '',
    description: tag.meta?.description || tag.displayName || '',
    quality,
    timestamp,
    retain,
    qos
  };
}

const SPB_DATATYPES = { bool: 'Boolean', int8: 'Int8', int16: 'Int16', int32: 'Int32', int64: 'Int64', uint8: 'UInt8', uint16: 'UInt16', uint32: 'UInt32', uint64: 'UInt64', float32: 'Float', float64: 'Double', string: 'String', datetime: 'DateTime' };
function sparkplugDatatype(type) {
  const t = String(type || '').toLowerCase();
  return SPB_DATATYPES[t] || (t ? `from the first value (declared type ${type})` : 'from the first value');
}

// ---- selection ------------------------------------------------------------------------------

/** What can be exported: every stored mapping, pipeline and model, with the facts a picker shows. */
function listExportable(ctx) {
  const row = (kind, o) => {
    const deps = depsOf(kind, o);
    return {
      id: o.id,
      name: o.name || null,
      enabled: o.enabled !== false,
      missing: deps.filter((d) => !describeDependency(ctx, d.kind, d.id).exists).map((d) => ({ kind: d.kind, id: d.id, field: d.field })),
      summary: summaryOf(kind, o)
    };
  };
  return {
    mappings: ctx.profiles.listIn('bindings').map((o) => row('mapping', o)),
    pipelines: ctx.profiles.listIn('pipelines').map((o) => row('pipeline', o)),
    models: ctx.profiles.listIn('models').map((o) => row('model', o))
  };
}

function summaryOf(kind, o) {
  if (kind === 'pipeline') {
    const repath = (o.transforms || []).find((t) => t.type === 'repath');
    return `${o.source?.filter || '?'} -> ${o.target?.type === 'historian' ? 'historian' : repath?.to || 'same topic'}`;
  }
  if (kind === 'model') return `${(o.attributes || []).length} attribute(s) -> ${o.target?.topic || '?'}`;
  const t = o.target || {};
  const where = t.mode === 'sparkplug' ? `Sparkplug ${t.group}/${t.edge}` : t.assetPath || t.assetPathTemplate || t.pathTemplate || 'uns/{name}';
  return `${o.source?.type || '?'} -> ${where}`;
}

/** Validate a selection body -> [{ kind, id }] (throws ExportError with a clear 400). */
function normalizeSelection(selection) {
  if (!isPlainObject(selection)) throw new ExportError('selection must be an object { mappings: [ids], pipelines: [ids], models: [ids] }');
  const out = [];
  for (const key of Object.keys(selection)) {
    if (!Object.hasOwn(SELECTION_KEYS, key)) throw new ExportError(`selection has an unknown key "${String(key).slice(0, 40)}" (allowed: mappings, pipelines, models)`);
  }
  // Always mappings, then pipelines, then models, whatever the order of the keys in the request.
  for (const key of Object.keys(SELECTION_KEYS)) {
    if (selection[key] === undefined) continue;
    const ids = selection[key];
    if (!Array.isArray(ids)) throw new ExportError(`selection.${key} must be an array of ids`);
    const seen = new Set();
    for (const id of ids) {
      if (typeof id !== 'string' || !id || id.length > 128) throw new ExportError(`selection.${key} holds an id that is not a non-empty string`);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ kind: SELECTION_KEYS[key], id });
    }
  }
  if (!out.length) throw new ExportError('Nothing is selected. Choose at least one mapping, pipeline or model.');
  if (out.length > MAX_ITEMS) throw new ExportError(`An export holds at most ${MAX_ITEMS} items; ${out.length} are selected.`);
  return out;
}

/** Selection -> export items (see the header). Unknown ids are a 404-style ExportError. */
function buildItems(selection, ctx) {
  const picked = normalizeSelection(selection);
  const items = [];
  for (const { kind, id } of picked) {
    const stored = ctx.profiles.getIn(KINDS[kind], id);
    if (!stored) throw new ExportError(`No ${kind} with id "${id}" exists.`, { status: 404 });
    const { rev: _rev, updatedAt: _updatedAt, ...clean } = stored;
    const config = redactSecrets(clean);
    const redacted = redactedPaths(clean, config);
    const base = {
      kind,
      collection: KINDS[kind],
      id,
      key: `${kind}:${id}`,
      name: stored.name || `${kind} ${id.slice(0, 8)}`,
      enabled: stored.enabled !== false,
      config,
      redacted,
      deps: depsOf(kind, config),
      warnings: redacted.length
        ? [`${redacted.length} field(s) have names the secret redaction treats as credentials and were blanked: ${redacted.slice(0, 8).join(', ')}${redacted.length > 8 ? ', ...' : ''}. Every artifact describes the item without them, so it differs from what this instance runs.`]
        : []
    };
    const item = kind === 'pipeline' ? pipelineItem(base, ctx) : kind === 'model' ? modelItem(base, ctx) : mappingItem(base, ctx);
    for (const d of item.deps) {
      if (!describeDependency(ctx, d.kind, d.id).exists) item.warnings.push(`It refers to ${DEP_LABEL[d.kind]} ${d.id} (${d.field}), which does not exist on this instance.`);
    }
    if (kind === 'mapping' && item.config.source?.type === 'iot') {
      item.warnings.push('The source is an IoT device detected on a broker. Detection settings are not part of an export; the device must be detected on the target instance under the same id.');
    }
    items.push(item);
  }
  return items;
}

/**
 * External dependencies of a set of items, merged by (kind, id):
 * [{ key, kind, label, id, name, type?, usedBy: [{ kind, id, name, field, role }] }]. No credentials,
 * no addresses: a name, a type and what it is used for.
 */
function collectDependencies(items, ctx) {
  const map = new Map();
  for (const item of items) {
    for (const d of item.deps) {
      let dep = map.get(d.key);
      if (!dep) {
        const info = describeDependency(ctx, d.kind, d.id);
        dep = { key: d.key, kind: d.kind, label: DEP_LABEL[d.kind], id: d.id, name: info.name, ...(info.type ? { type: info.type } : {}), usedBy: [] };
        map.set(d.key, dep);
      }
      dep.usedBy.push({ kind: item.kind, id: item.id, name: item.name, field: d.field, role: d.role });
    }
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Stored contracts on a broker whose filter overlaps an output topic of the items. */
function contractsUsed(items, ctx) {
  const out = [];
  for (const c of ctx.profiles.listIn('contracts')) {
    if (!c?.brokerId || !c.filter) continue;
    const users = items.filter((item) =>
      item.outputs.some((o) => o.kind === 'mqtt' && o.broker === `broker:${c.brokerId}` && mq.filtersOverlap(String(c.filter), o.pattern ? o.filter || '#' : o.address))
    );
    if (!users.length) continue;
    const { rev: _rev, updatedAt: _updatedAt, ...clean } = c;
    out.push({ contract: redactSecrets(clean), usedBy: users.map((u) => u.key) });
  }
  return out;
}

module.exports = {
  KINDS,
  DEP_LABEL,
  ExportError,
  listExportable,
  normalizeSelection,
  buildItems,
  collectDependencies,
  contractsUsed,
  describeDependency,
  depsOf,
  describeTransforms,
  filterToAddress,
  templateToAddress,
  templateToFilter,
  redactedPaths,
  valueSchema
};
