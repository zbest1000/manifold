'use strict';

const crypto = require('crypto');
const { ExportError, listExportable, buildItems, collectDependencies } = require('./items');
const { buildVectors, MAX_SAMPLES, DEFAULT_SAMPLES } = require('./vectors');
const { buildSpecPack } = require('./specPack');
const { buildBundle, inspectBundle, importBundle } = require('./bundle');
const brokerRules = require('./brokerRules');
const { createZip } = require('./zip');

/**
 * Exportable artifacts for mappings, pipelines and models.
 *
 * One request describes an export:
 *   { selection: { mappings: [ids], pipelines: [ids], models: [ids] },
 *     artifacts: ['spec', 'bundle', 'brokers'],     default: all three
 *     brokerTargets: ['emqx', 'hivemq'],            default: all targets
 *     includeSamples: true,                         default: true; false leaves every plant value out
 *     samples: { '<kind>:<id>': [sample] },         optional inputs to use instead of captured ones
 *     maxSamples: 20 }
 *
 * buildExport(request, ctx) -> { files: [{ path, data }], manifest, preview }. It only reads: the
 * profile store, the latest messages of the topic store, and the engines' classes (run against a
 * recorder, see vectors.js). It publishes nothing, writes no setting and opens no connection.
 *
 * Archive layout (a ZIP, written by zip.js):
 *   README.md                what the archive holds
 *   manifest.json            format, selection, file list with SHA-256, coverage, warnings
 *   spec/                    spec pack (specPack.js)
 *   vectors/                 sample inputs and exact outputs (vectors.js), unless left out
 *   bundle/manifold-bundle.json   importable by another Manifold (bundle.js)
 *   brokers/                 broker rule configs and their coverage report (brokerRules/)
 */

const ARTIFACTS = ['spec', 'bundle', 'brokers'];
const FORMAT = 1;
const SAMPLE_NOTICE = 'The samples hold real values captured from the plant (topics and payloads). Treat the archive as plant data, or export without samples.';

function normalizeRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ExportError('the request body must be a JSON object');
  const allowed = new Set(['selection', 'artifacts', 'brokerTargets', 'includeSamples', 'samples', 'maxSamples']);
  for (const k of Object.keys(body)) if (!allowed.has(k)) throw new ExportError(`unknown field "${String(k).slice(0, 40)}" (allowed: ${[...allowed].join(', ')})`);
  let artifacts = ARTIFACTS;
  if (body.artifacts !== undefined) {
    if (!Array.isArray(body.artifacts) || !body.artifacts.length) throw new ExportError(`artifacts must be a non-empty array of ${ARTIFACTS.join(', ')}`);
    for (const a of body.artifacts) if (!ARTIFACTS.includes(a)) throw new ExportError(`unknown artifact "${String(a).slice(0, 40)}" (supported: ${ARTIFACTS.join(', ')})`);
    artifacts = ARTIFACTS.filter((a) => body.artifacts.includes(a));
  }
  if (body.includeSamples !== undefined && typeof body.includeSamples !== 'boolean') throw new ExportError('includeSamples must be true or false');
  const includeSamples = body.includeSamples !== false;
  if (body.samples !== undefined && !includeSamples) throw new ExportError('samples were supplied but includeSamples is false');
  if (body.maxSamples !== undefined && !(Number.isInteger(body.maxSamples) && body.maxSamples >= 1 && body.maxSamples <= MAX_SAMPLES)) {
    throw new ExportError(`maxSamples must be a whole number from 1 to ${MAX_SAMPLES}`);
  }
  return {
    selection: body.selection,
    artifacts,
    brokerTargets: artifacts.includes('brokers') ? brokerRules.normalizeTargets(body.brokerTargets) : [],
    includeSamples,
    samples: body.samples,
    maxSamples: body.maxSamples || DEFAULT_SAMPLES
  };
}

function vectorsReadme(vectors) {
  const total = vectors.items.reduce((n, i) => n + i.cases.length, 0);
  return `# Test vectors

**This folder holds real plant values.** The inputs were captured from the live system (or supplied by the person who made the export) and the expected outputs are computed from them.

\`vectors.json\` holds ${total} sample input${total === 1 ? '' : 's'} for ${vectors.items.length} item${vectors.items.length === 1 ? '' : 's'} and, for each input, the exact messages Manifold publishes. The expected messages were produced by running the inputs through the engine code that runs in Manifold (the pipeline engine, the model engine, the mapping engine), not by a separate calculation.

## Format

\`\`\`text
{
  "format": 1,
  "items": [
    {
      "key": "pipeline:<id>",        which exported item
      "mode": "independent",         "independent": each case stands alone
                                     "sequence": apply the cases in order, starting from an empty state
      "startup": [ message ],        messages published when the item starts, before any input
      "cases": [
        { "id": "...",
          "input": message,
          "expected": [ message ],   everything published because of this input; [] means nothing
          "note": "..."              why nothing is published, where that is the case
        }
      ]
    }
  ]
}
\`\`\`

A message:

| Field | Meaning |
| --- | --- |
| \`kind\` | \`mqtt\` (an MQTT message), \`tag\` (input only: a value read from a device or an OPC UA server), \`historian\` (output only: a point written to a historian), \`sparkplug\` (output only: a Sparkplug B DDATA message) |
| \`broker\` | which broker, as \`broker:<id>\`; the ids are those of \`manifest.json\` and the bundle |
| \`topic\`, \`qos\`, \`retain\` | the MQTT topic, QoS and retain flag |
| \`payloadEncoding\` | how \`payload\` is written: \`json\`, \`utf8\` or \`base64\` |
| \`payload\` | \`json\`: the payload as a JSON value. \`utf8\`: the payload as text. \`base64\`: the payload bytes in base64 (binary payloads, Sparkplug B) |
| \`payloadText\` | \`json\` only: the exact text on the wire |
| \`timestamp\` | input only: when the message arrived, in milliseconds since 1970-01-01 UTC |
| \`source\` | input only: \`captured\` from the live system or \`supplied\` in the export request |
| \`redacted\` | input only, \`true\` when fields with credential-like names were blanked before the engine ran. The expected output belongs to the blanked input shown here |
| \`volatile\` | output only: JSON Pointers to fields that hold the time of the run (for example \`/_ts\`). Do not compare them |
| \`arrivalTime\` | output only: JSON Pointers to fields that hold the arrival time of the input. In the sample they equal \`input.timestamp\`; in a replay they hold the time your system received the message |

A \`tag\` input has \`address\`, \`value\`, \`quality\` (192 good, 64 uncertain, 0 bad) and \`timestamp\` in place of topic and payload.

## How to compare

- Topics, QoS and retain flag must be equal.
- Compare \`json\` payloads as JSON values: the order of keys, white space and the spelling of numbers (\`5\` and \`5.0\`) do not matter.
- Compare \`utf8\` payloads as text and \`base64\` payloads as bytes. For \`sparkplug\` outputs compare the decoded \`metrics\`; sequence numbers and the payload timestamp differ between runs.
- Skip \`volatile\` fields. Expect your own receive time in \`arrivalTime\` fields.
`;
}

function topReadme({ request, items, vectors, coverage, warnings, meta }) {
  const L = [];
  L.push('# Manifold export', '');
  L.push(`Exported from Manifold ${meta.version} on ${meta.generatedAt}. This archive describes ${items.length} item${items.length === 1 ? '' : 's'} so that the same behaviour can be built on another system, or loaded into another Manifold.`, '');
  L.push('| Item | Kind |', '| --- | --- |');
  for (const i of items) L.push(`| ${String(i.name).replace(/\|/g, '\\|')} | ${i.kind} |`);
  L.push('', '## Contents', '');
  L.push('- `manifest.json`: the selection, every file with its SHA-256, the coverage of the broker targets and all warnings.');
  if (request.artifacts.includes('spec')) L.push('- `spec/`: the spec pack. Start with `spec/specification.md`. It needs no Manifold and no particular broker.');
  if (vectors) L.push('- `vectors/`: sample inputs and the exact outputs Manifold produces for them. `vectors/README.md` describes the format.');
  if (request.artifacts.includes('bundle')) L.push('- `bundle/manifold-bundle.json`: the items as a file another Manifold can import (Import bundle on the Tags or Pipelines page). It holds no credentials. Every connection it refers to must be mapped to a connection of the target instance, and imported items arrive switched off.');
  if (request.artifacts.includes('brokers')) L.push('- `brokers/`: rule configurations for MQTT brokers, one folder per broker product, with `brokers/coverage.json` saying for every item and step what was translated.');
  L.push('');
  if (vectors) L.push('## Plant data', '', SAMPLE_NOTICE, '');
  else L.push('## Samples', '', 'This export was made without samples. It holds configuration and descriptions, and no captured values.', '');
  L.push('## Secrets', '', 'The archive holds no passwords, tokens, keys, certificates or webhook addresses. Fields whose names look like credentials are blanked in every file, also inside sample payloads.', '');
  if (coverage.length) {
    L.push('## Broker targets', '');
    L.push('| Target | Item | Coverage | Run against a real broker |', '| --- | --- | --- | --- |');
    for (const c of coverage) for (const i of c.items) L.push(`| ${c.name} | ${i.kind} ${String(i.name).replace(/\|/g, '\\|')} | ${i.status} | ${i.status === 'none' ? 'n/a' : c.verification.runAgainstBroker ? `rules of this form, on ${c.verification.broker}` : 'NO'} |`);
    L.push('', '`full`: every step is translated. `partial`: a configuration is emitted, labelled PARTIAL, with the missing steps listed. `none`: nothing is emitted, with the reason. The README of each target folder has the details.', '');
  }
  if (warnings.length) {
    L.push('## Warnings', '');
    for (const w of warnings) L.push(`- ${w.message}`);
    L.push('');
  }
  return L.join('\n');
}

/** Build every file of an export. `ctx`: { profiles, mqttManager, bindings?, devices?, iot?, version }. */
async function buildExport(body, ctx) {
  const request = normalizeRequest(body);
  const items = buildItems(request.selection, ctx);
  const dependencies = collectDependencies(items, ctx);
  const meta = { version: ctx.version || 'unknown', generatedAt: (ctx.now ? ctx.now() : new Date()).toISOString(), title: items.length === 1 ? `Specification: ${items[0].name}` : `Specification of ${items.length} Manifold items` };
  const warnings = [];
  // Every message names its item, so it reads on its own in the dialog, the README and the manifest.
  const label = (key) => {
    const item = items.find((i) => i.key === key);
    return item ? `${item.kind} "${item.name}"` : key;
  };
  for (const item of items) for (const w of item.warnings || []) warnings.push({ item: item.key, message: `${label(item.key)}: ${w}` });

  let vectors = null;
  if (request.includeSamples) {
    vectors = await buildVectors(items, ctx, { samples: request.samples, maxSamples: request.maxSamples });
    warnings.push(...vectors.warnings);
    if (vectors.items.some((v) => v.cases.length)) warnings.unshift({ message: SAMPLE_NOTICE });
  }

  const files = [];
  if (request.artifacts.includes('spec')) files.push(...buildSpecPack(items, dependencies, vectors, meta));
  if (vectors) {
    files.push({ path: 'vectors/README.md', data: vectorsReadme(vectors) });
    files.push({
      path: 'vectors/vectors.json',
      data: `${JSON.stringify({ format: vectors.format, generatedAt: meta.generatedAt, containsPlantData: true, payloadEncodings: ['json', 'utf8', 'base64'], items: vectors.items }, null, 2)}\n`
    });
  }
  if (request.artifacts.includes('bundle')) files.push({ path: 'bundle/manifold-bundle.json', data: `${JSON.stringify(buildBundle(items, ctx, meta), null, 2)}\n` });
  let coverage = [];
  if (request.artifacts.includes('brokers')) {
    const translated = brokerRules.translate(items, request.brokerTargets);
    coverage = translated.coverage;
    files.push(...translated.files);
    for (const c of coverage) {
      for (const i of c.items) {
        if (i.status === 'partial') warnings.push({ item: i.item, message: `${label(i.item)}, ${c.name}: the configuration is PARTIAL. Not translated: ${i.steps.filter((s) => s.status === 'not-translated').map((s) => s.step).join('; ')}.` });
        if (i.status === 'none') warnings.push({ item: i.item, message: `${label(i.item)}, ${c.name}: no configuration is generated. ${i.reasons[0]}` });
      }
      if (!c.verification.runAgainstBroker && c.items.some((i) => i.status !== 'none')) warnings.push({ message: `${c.name}: ${c.verification.statement}` });
    }
  }
  files.unshift({ path: 'README.md', data: topReadme({ request, items, vectors, coverage, warnings, meta }) });

  const listing = files.map((f) => {
    const buf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    return { path: f.path, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  });
  const summary = {
    items: items.map((i) => ({ key: i.key, kind: i.kind, id: i.id, name: i.name, enabled: i.enabled, outputs: i.outputs.length, tags: i.tags.length, samples: vectors ? vectors.items.find((v) => v.key === i.key)?.cases.length || 0 : null })),
    dependencies: dependencies.map((d) => ({ key: d.key, kind: d.kind, label: d.label, name: d.name, ...(d.type ? { type: d.type } : {}), usedBy: d.usedBy })),
    includesSamples: Boolean(vectors),
    containsPlantData: Boolean(vectors && vectors.items.some((v) => v.cases.length)),
    artifacts: request.artifacts,
    brokerTargets: request.brokerTargets,
    coverage,
    warnings
  };
  const manifest = { manifoldExport: FORMAT, generatedAt: meta.generatedAt, manifoldVersion: meta.version, ...summary, files: listing };
  files.push({ path: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` });
  const manifestBytes = Buffer.byteLength(files[files.length - 1].data);
  return {
    files,
    manifest,
    preview: { ...summary, files: [...listing.map(({ path, bytes }) => ({ path, bytes })), { path: 'manifest.json', bytes: manifestBytes }], fileName: archiveName(meta.generatedAt) }
  };
}

const archiveName = (iso) => `manifold-export-${iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.zip`;

/** The archive of an export: -> { fileName, buffer, manifest }. */
async function buildArchive(body, ctx) {
  const built = await buildExport(body, ctx);
  return { fileName: built.preview.fileName, buffer: createZip(built.files, { date: new Date(built.manifest.generatedAt) }), manifest: built.manifest };
}

module.exports = {
  ARTIFACTS,
  ExportError,
  listExportable,
  listTargets: brokerRules.listTargets,
  buildExport,
  buildArchive,
  inspectBundle,
  importBundle
};
