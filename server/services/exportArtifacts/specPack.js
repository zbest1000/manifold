'use strict';

const { filterToAddress } = require('./items');

/**
 * Spec pack: a vendor-neutral description of what the selected items publish, for an engineer who
 * builds the same thing on another system.
 *
 *   spec/specification.md   the rules in words, per item
 *   spec/topic-tree.txt     the output topics as a tree
 *   spec/tags.csv           one row per published value
 *   spec/asyncapi.json      AsyncAPI 3.0.0: output channels (send) and consumed input channels (receive)
 *   spec/schemas/*.json     one JSON Schema (2020-12) per distinct output payload shape
 *   spec/sparkplug.json     group / node / device / metric structure, when an item publishes Sparkplug B
 *
 * Pure: (items, dependencies, vectors, meta) -> [{ path, data }].
 */

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x';
const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

// ---- schemas ---------------------------------------------------------------------------

/** Distinct output payload schemas: -> { files, nameOf(output) }. */
function collectSchemas(items) {
  const byBody = new Map(); // JSON of schema -> name
  const used = new Set();
  const names = new Map(); // output object -> name
  const schemas = [];
  for (const item of items) {
    item.outputs.forEach((o) => {
      if (o.kind !== 'mqtt' || !o.schema) return;
      const body = JSON.stringify(o.schema);
      let name = byBody.get(body);
      if (!name) {
        const valueType = o.format === 'envelope' ? o.schema.properties?.v?.type : o.schema.type;
        const base = o.schemaName || (o.format === 'object' ? `${item.kind}-${slug(item.name)}-object` : o.format === 'passthrough' ? 'passthrough' : `${o.format}-${slug(Array.isArray(valueType) ? valueType.join('-') : valueType || 'any')}`);
        name = base;
        for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
        used.add(name);
        byBody.set(body, name);
        schemas.push({ name, schema: o.schema });
      }
      names.set(o, name);
    });
  }
  return { schemas, nameOf: (o) => names.get(o) || null };
}

// ---- CSV ---------------------------------------------------------------------------------

const TAG_COLUMNS = [
  ['item_kind', (r) => r.itemKind],
  ['item_name', (r) => r.itemName],
  ['broker', (r) => r.broker],
  ['output_topic', (r) => r.outputTopic],
  ['topic_is_pattern', (r) => (r.topicIsPattern ? 'yes' : 'no')],
  ['member', (r) => r.member],
  ['source', (r) => r.source],
  ['payload_format', (r) => r.payloadFormat],
  ['data_type', (r) => r.dataType],
  ['unit', (r) => r.unit],
  ['scale', (r) => r.scale],
  ['offset', (r) => r.offset],
  ['precision', (r) => r.precision],
  ['limits', (r) => r.limits],
  ['range_min', (r) => r.rangeMin],
  ['range_max', (r) => r.rangeMax],
  ['deadband', (r) => r.deadband],
  ['description', (r) => r.description],
  ['quality', (r) => r.quality],
  ['timestamp', (r) => r.timestamp],
  ['retain', (r) => (r.retain === '' || r.retain === undefined ? '' : r.retain ? 'yes' : 'no')],
  ['qos', (r) => r.qos]
];

/** One CSV cell (RFC 4180). Text that a spreadsheet would run as a formula gets a leading apostrophe. */
function csvCell(v) {
  if (v === undefined || v === null) return '';
  let s = String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function tagsCsv(items, brokerLabel) {
  const lines = [TAG_COLUMNS.map(([h]) => h).join(',')];
  for (const item of items) {
    const out = item.outputs.find((o) => o.kind === 'mqtt' || o.kind === 'sparkplug');
    const broker = item.sparkplug ? brokerLabel(item.sparkplug.broker) : out?.broker ? brokerLabel(out.broker) : '';
    for (const t of item.tags) {
      const row = { ...t, itemKind: item.kind, itemName: item.name, broker };
      lines.push(TAG_COLUMNS.map(([, get]) => csvCell(get(row))).join(','));
    }
  }
  return `${lines.join('\r\n')}\r\n`;
}

// ---- topic tree ----------------------------------------------------------------------------

function topicTree(items, brokerLabel) {
  const byBroker = new Map();
  for (const item of items) {
    for (const o of item.outputs) {
      if (o.kind !== 'mqtt') continue;
      if (!byBroker.has(o.broker)) byBroker.set(o.broker, { children: new Map() });
      let node = byBroker.get(o.broker);
      for (const seg of String(o.address).split('/')) {
        if (!node.children.has(seg)) node.children.set(seg, { children: new Map() });
        node = node.children.get(seg);
      }
      (node.leaves = node.leaves || []).push(`${o.format}${o.retain ? ', retained' : ''}, QoS ${o.qos}  <- ${item.kind} "${item.name}"`);
    }
    if (item.sparkplug) {
      if (!byBroker.has(item.sparkplug.broker)) byBroker.set(item.sparkplug.broker, { children: new Map() });
      let node = byBroker.get(item.sparkplug.broker);
      for (const seg of ['spBv1.0', item.sparkplug.group, '{NBIRTH|DBIRTH|DDATA|DDEATH|NDEATH}', item.sparkplug.node, '{device}']) {
        if (!node.children.has(seg)) node.children.set(seg, { children: new Map() });
        node = node.children.get(seg);
      }
      (node.leaves = node.leaves || []).push(`Sparkplug B  <- ${item.kind} "${item.name}" (see sparkplug.json)`);
    }
  }
  const lines = ['Output topics of this export. Levels in {braces} take their value from the input (see specification.md).', ''];
  const walk = (node, prefix) => {
    const keys = [...node.children.keys()].sort();
    keys.forEach((k, i) => {
      const last = i === keys.length - 1;
      const child = node.children.get(k);
      const note = child.leaves ? `    [${child.leaves.join('; ')}]` : '';
      lines.push(`${prefix}${last ? '`-- ' : '|-- '}${k === '' ? '(empty level)' : k}${note}`);
      walk(child, `${prefix}${last ? '    ' : '|   '}`);
    });
  };
  for (const [broker, root] of [...byBroker.entries()].sort()) {
    lines.push(`Broker ${brokerLabel(broker)}`);
    walk(root, '');
    lines.push('');
  }
  if (!byBroker.size) lines.push('(no MQTT output topics)', '');
  return lines.join('\n');
}

// ---- AsyncAPI --------------------------------------------------------------------------------

const idOf = (s) => String(s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';

function asyncApi(items, dependencies, schemaInfo, meta) {
  const servers = {};
  const serverId = new Map();
  for (const d of dependencies.filter((x) => x.kind === 'broker')) {
    const id = idOf(d.name || d.id);
    let key = id;
    for (let n = 2; servers[key]; n++) key = `${id}_${n}`;
    serverId.set(d.key, key);
    servers[key] = {
      host: 'broker.invalid:1883',
      protocol: 'mqtt',
      description: `Placeholder address. The export holds no broker addresses or credentials. In Manifold this broker is named "${d.name || d.id}".`
    };
  }
  const channels = {};
  const operations = {};
  const messages = {};
  const schemas = {};
  for (const s of schemaInfo.schemas) schemas[idOf(s.name)] = s.schema;
  const unique = (obj, base) => {
    let key = base;
    for (let n = 2; obj[key]; n++) key = `${base}_${n}`;
    return key;
  };
  const serverRef = (broker) => (serverId.has(broker) ? [{ $ref: `#/servers/${serverId.get(broker)}` }] : undefined);
  const addChannel = (address, parameters, broker, description) => {
    const key = unique(channels, idOf(address));
    channels[key] = { address, description, messages: {}, ...(serverRef(broker) ? { servers: serverRef(broker) } : {}), ...(parameters && Object.keys(parameters).length ? { parameters } : {}) };
    return key;
  };
  for (const item of items) {
    const itemId = idOf(`${item.kind}_${item.name}`);
    item.outputs.forEach((o) => {
      if (o.kind !== 'mqtt') return;
      const schemaName = schemaInfo.nameOf(o);
      const msgKey = unique(messages, idOf(`${itemId}_${schemaName || o.format}`));
      messages[msgKey] = {
        name: msgKey,
        title: `${item.kind} ${item.name}: ${o.format}`,
        summary: o.summary || '',
        contentType: o.format === 'plain' || o.format === 'passthrough' ? 'text/plain' : 'application/json',
        payload: schemaName ? { $ref: `#/components/schemas/${idOf(schemaName)}` } : {}
      };
      const ch = addChannel(o.address, o.parameters, o.broker, o.summary || `Output of ${item.kind} ${item.name}.`);
      channels[ch].messages[msgKey] = { $ref: `#/components/messages/${msgKey}` };
      operations[unique(operations, `publish_${ch}`)] = {
        action: 'send',
        channel: { $ref: `#/channels/${ch}` },
        summary: `${item.kind} "${item.name}" publishes here.`,
        messages: [{ $ref: `#/channels/${ch}/messages/${msgKey}` }],
        bindings: { mqtt: { qos: o.qos, retain: Boolean(o.retain), bindingVersion: '0.2.0' } }
      };
    });
    item.inputs.forEach((i) => {
      if (i.kind !== 'mqtt') return;
      const { address, parameters } = i.filter !== undefined ? filterToAddress(i.filter) : { address: i.topic, parameters: {} };
      const msgKey = unique(messages, idOf(`${itemId}_input`));
      messages[msgKey] = {
        name: msgKey,
        title: `${item.kind} ${item.name}: input`,
        summary: i.sparkplug ? 'Sparkplug B payload (protobuf).' : i.field ? `The value is read from field ${i.field} of a JSON payload.` : 'Any payload: JSON or plain text.',
        contentType: i.sparkplug ? 'application/x-protobuf' : 'application/octet-stream',
        payload: {}
      };
      const ch = addChannel(address, parameters, i.broker, `Input of ${item.kind} ${item.name}${i.filter !== undefined ? ` (MQTT filter ${i.filter})` : ''}.`);
      channels[ch].messages[msgKey] = { $ref: `#/components/messages/${msgKey}` };
      operations[unique(operations, `consume_${ch}`)] = {
        action: 'receive',
        channel: { $ref: `#/channels/${ch}` },
        summary: `${item.kind} "${item.name}" reads this.`,
        messages: [{ $ref: `#/channels/${ch}/messages/${msgKey}` }]
      };
    });
  }
  return {
    asyncapi: '3.0.0',
    info: {
      title: meta.title,
      version: '1.0.0',
      description:
        'Topics and payloads of mappings, pipelines and models exported from Manifold. Operations with action "send" are the outputs to build; operations with action "receive" are the inputs they read. The rules that turn inputs into outputs are in specification.md. A channel parameter named "rest" or "levelsNplus" stands for one or more topic levels, which goes beyond the single-level parameters of AsyncAPI; treat it as documentation. Sparkplug B output is described in sparkplug.json, not here.'
    },
    ...(Object.keys(servers).length ? { servers } : {}),
    channels,
    operations,
    components: { messages, schemas }
  };
}

// ---- specification.md --------------------------------------------------------------------------

const KIND_TITLE = { mapping: 'Mapping', pipeline: 'Pipeline', model: 'Model' };

function specification(items, dependencies, schemaInfo, vectors, meta, brokerLabel) {
  const L = [];
  L.push(`# ${meta.title}`, '');
  L.push(`This document specifies ${items.length} item${items.length === 1 ? '' : 's'} exported from Manifold ${meta.version} on ${meta.generatedAt}. It says which messages are read, what is done to them and which messages are published, so that the same behaviour can be built on another system without Manifold.`, '');
  L.push('The other files of the spec pack hold the same information in machine-readable form: `tags.csv` (one row per published value), `asyncapi.json` (channels and payload schemas), `schemas/` (JSON Schema per payload shape) and `topic-tree.txt`.', '');
  L.push('## Terms', '');
  L.push('- **Topic level**: one part of an MQTT topic between slashes. `acme/dallas/line4` has three levels. Levels are counted from 1.');
  L.push('- **Filter**: an MQTT subscription pattern. `+` stands for exactly one level, `#` for all remaining levels.');
  L.push('- **Plain payload**: the bare value as text, for example `21.5`, `true` or `running`.');
  L.push('- **Envelope**: a JSON object that carries a value with its timestamp and quality: `{"v": 21.5, "t": 1767225600000, "q": 192}`. `t` is in milliseconds since 1970-01-01 UTC. `q` is the quality on the OPC scale: 192 good, 64 uncertain, 0 bad. `u`, where present, is the engineering unit.');
  L.push('- **Retained**: the broker keeps the last message of the topic and sends it to every new subscriber.');
  L.push('- **Mapping**: publishes tags of a device, an OPC UA server or MQTT topics under one asset path. **Pipeline**: republishes each message of a filter after a list of steps. **Model**: merges the latest values of several topics into one object.', '');
  if (dependencies.length) {
    L.push('## Connections', '');
    L.push('The items refer to these connections. The export holds their names only, never an address or a credential.', '');
    L.push('| Kind | Name in Manifold | Used by |', '| --- | --- | --- |');
    for (const d of dependencies) {
      const users = d.usedBy.map((u) => `${u.kind} "${u.name}" (${u.role})`);
      L.push(`| ${d.label}${d.type ? ` (${cell(d.type)})` : ''} | ${cell(d.name || d.id)} | ${cell([...new Set(users)].join(', '))} |`);
    }
    L.push('');
  }
  const vectorByKey = new Map((vectors?.items || []).map((v) => [v.key, v]));
  for (const item of items) {
    L.push(`## ${KIND_TITLE[item.kind]}: ${item.name}`, '');
    if (!item.enabled) L.push('This item is switched off in Manifold. The specification describes what it does when it is on.', '');
    for (const w of item.warnings || []) L.push(`> Warning: ${w}`, '');
    L.push('### Inputs', '');
    for (const i of item.inputs) {
      if (i.kind === 'mqtt') L.push(`- MQTT ${i.filter !== undefined ? `filter ${code(i.filter)}` : `topic ${code(i.topic)}`} on broker ${brokerLabel(i.broker)}${i.field ? `, field ${code(i.field)}` : ''}${i.attribute ? ` (attribute ${code(i.attribute)})` : ''}${i.sparkplug ? ' (Sparkplug B)' : ''}`);
      else L.push(`- Tags of ${i.source}. The source addresses are in the \`source\` column of \`tags.csv\`.`);
    }
    L.push('', '### Rule', '');
    item.rules.forEach((r, n) => L.push(`${n + 1}. ${r}`));
    L.push('', '### Outputs', '');
    const outs = item.outputs.filter((o) => o.kind === 'mqtt');
    if (outs.length) {
      const shown = outs.slice(0, 200);
      L.push('| Topic | Payload | QoS | Retained | Schema |', '| --- | --- | --- | --- | --- |');
      for (const o of shown) {
        const name = schemaInfo.nameOf(o);
        L.push(`| ${code(o.address)} | ${o.format} | ${o.qos} | ${o.retain ? 'yes' : 'no'} | ${name ? `\`schemas/${name}.schema.json\`` : ''} |`);
      }
      if (outs.length > shown.length) L.push('', `${outs.length - shown.length} more topics are listed in \`tags.csv\` and \`asyncapi.json\`.`);
      const params = outs.flatMap((o) => Object.entries(o.parameters || {}));
      if (params.length) {
        L.push('', 'Levels in braces:', '');
        for (const [name, p] of new Map(params)) L.push(`- ${code(`{${name}}`)}: ${p.description}`);
      }
    }
    for (const o of item.outputs.filter((x) => x.kind === 'historian')) L.push(`- Historian ${brokerLabel(o.historian)}: ${o.summary} Tag name: ${code(o.tagPattern)}.`);
    if (item.sparkplug) {
      const sp = item.sparkplug;
      L.push(`Sparkplug B on broker ${brokerLabel(sp.broker)}: group ${code(sp.group)}, edge node ${code(sp.node)}, ${sp.devices.length} device${sp.devices.length === 1 ? '' : 's'}. The devices, metrics and metric datatypes are in \`sparkplug.json\`. Sparkplug payloads are protobuf, so there is no JSON Schema for them.`);
    }
    if (!item.outputs.length && !item.sparkplug) L.push('This item has no output that could be determined.');
    L.push('', '### Notes', '');
    for (const n of item.notes) L.push(`- ${n}`);
    const v = vectorByKey.get(item.key);
    if (v) L.push(`- Test vectors: ${v.cases.length} sample input${v.cases.length === 1 ? '' : 's'} in \`../vectors/vectors.json\` under ${code(item.key)}${v.mode === 'sequence' ? ', to be applied in order' : ''}.`);
    L.push('');
  }
  L.push('## How to check an implementation', '');
  if (vectors) {
    L.push('`../vectors/vectors.json` holds sample inputs and, for each, the exact messages Manifold publishes. The expected messages were produced by the same engine code that runs in Manifold. To check another implementation:', '');
    L.push('1. Start it with an empty state.');
    L.push('2. For each item, publish every `input` in the order given and collect what the implementation publishes.');
    L.push('3. Compare with `expected`: the same topics, the same QoS and retain flag, and equal payloads. Compare JSON payloads as JSON values. Skip the fields listed under `volatile` (they hold the time of the run) and expect the receive time of your system in the fields listed under `arrivalTime`.');
    L.push('', '`../vectors/README.md` describes the file format.', '');
    L.push('The samples hold real values captured from the plant. Treat the export as plant data.', '');
  } else {
    L.push('This export was made without samples, so it holds no test vectors. Export again with samples to get inputs and the exact outputs Manifold produces for them.', '');
  }
  return `${L.join('\n')}`;
}

// ---- entry ------------------------------------------------------------------------------------

function buildSpecPack(items, dependencies, vectors, meta) {
  const names = new Map(dependencies.map((d) => [d.key, d.name || d.id]));
  const brokerLabel = (key) => `"${names.get(key) || String(key).replace(/^[a-zA-Z]+:/, '')}"`;
  const schemaInfo = collectSchemas(items);
  const files = [];
  files.push({ path: 'spec/specification.md', data: specification(items, dependencies, schemaInfo, vectors, meta, brokerLabel) });
  files.push({ path: 'spec/topic-tree.txt', data: topicTree(items, brokerLabel) });
  files.push({ path: 'spec/tags.csv', data: tagsCsv(items, (k) => names.get(k) || String(k).replace(/^[a-zA-Z]+:/, '')) });
  files.push({ path: 'spec/asyncapi.json', data: `${JSON.stringify(asyncApi(items, dependencies, schemaInfo, meta), null, 2)}\n` });
  for (const s of schemaInfo.schemas) {
    files.push({ path: `spec/schemas/${s.name}.schema.json`, data: `${JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...s.schema }, null, 2)}\n` });
  }
  const sparkplug = items.filter((i) => i.sparkplug);
  if (sparkplug.length) {
    files.push({
      path: 'spec/sparkplug.json',
      data: `${JSON.stringify(
        {
          format: 1,
          description:
            'Sparkplug B structure published by the exported mappings. Topics are spBv1.0/<group>/<message type>/<node>[/<device>]. NBIRTH and DBIRTH declare every metric with its datatype and properties; DDATA carries changed values; DDEATH and NDEATH announce that a device or the node is offline. A datatype given as "from the first value" is chosen at run time from the JavaScript type of the first sample (number: Double, true/false: Boolean, text: String).',
          nodes: sparkplug.map((i) => ({ item: i.key, name: i.name, broker: names.get(i.sparkplug.broker) || null, group: i.sparkplug.group, node: i.sparkplug.node, devices: i.sparkplug.devices }))
        },
        null,
        2
      )}\n`
    });
  }
  return files;
}

module.exports = { buildSpecPack, collectSchemas, csvCell, asyncApi };
