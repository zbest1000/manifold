'use strict';

const { STATUS, none, blockers, DIFFERENCES } = require('./common');

/**
 * HiveMQ Data Hub target: one data policy with one transformation script per pipeline.
 *
 * NOT RUN AGAINST A REAL BROKER. The HiveMQ documentation site was not reachable when this target
 * was written and no HiveMQ broker with Data Hub was available. The syntax follows the official
 * HiveMQ policy cookbooks repository (github.com/hivemq/hivemq-policy-cookbooks, commit f7d1becf of
 * 2024-08-27): the `transform(publish, context)` entry point, `publish.topic`, `publish.payload`,
 * `context.branches["<id>"].addPublish({ topic, payload })`, and a policy with `matching`,
 * `validation`, `Serdes.deserialize`, `fn:<script id>:latest` with `onBranch`, and
 * `Serdes.serialize`. Nothing outside those examples is used. The logic of each generated script is
 * run in Node against the test vectors (see the tests); that checks the JavaScript, not Data Hub.
 *
 * Every export of this target repeats that statement in its README, in each script and in the
 * coverage report.
 */

const TARGET = {
  id: 'hivemq',
  name: 'HiveMQ Data Hub',
  directory: 'brokers/hivemq',
  verification: {
    runAgainstBroker: false,
    broker: null,
    syntaxSource: 'HiveMQ policy cookbooks repository (github.com/hivemq/hivemq-policy-cookbooks, commit f7d1becf, 2024-08-27). The HiveMQ documentation site was not consulted.',
    statement: 'NOT RUN AGAINST A REAL BROKER. These policies and scripts have never been loaded into HiveMQ. Their syntax follows published HiveMQ examples; their logic was run in Node only. Test them on a non-production broker before use.'
  }
};

const BRANCH = 'manifold-out';

/** The fixed part of every script: the pipeline steps as the Manifold pipeline engine applies them. */
const RUNTIME = `
function applyTemplate(template, topic) {
  const segs = topic.split("/");
  return String(template)
    .replace(/\\{topic\\}/g, topic)
    .replace(/\\{(\\d+)-\\}/g, function (_, n) { return segs.slice(Number(n) - 1).join("/"); })
    .replace(/\\{(\\d+)\\}/g, function (_, n) { const s = segs[Number(n) - 1]; return s === undefined || s === null ? "" : s; });
}

// Source timestamp and quality of an input {v,t,q} envelope, or null.
function envelopeOf(p) {
  if (p === null || typeof p !== "object" || Array.isArray(p) || !("v" in p)) return null;
  let keys = 0;
  for (const k in p) {
    keys += 1;
    if (keys > 3 || (k !== "v" && k !== "t" && k !== "q")) return null;
  }
  let t;
  if (typeof p.t === "number" && isFinite(p.t) && p.t > 0) t = p.t;
  else if (typeof p.t === "string") {
    const ms = Date.parse(p.t);
    if (isFinite(ms)) t = ms;
  }
  const q = typeof p.q === "number" && isFinite(p.q) && p.q >= 0 ? p.q : undefined;
  if (t === undefined && q === undefined) return null;
  return { t: t, q: q };
}

function matchFilter(filter, topic) {
  if (filter === topic) return true;
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    const seg = f[i];
    if (seg === "#") return !(i === 0 && t[0].charAt(0) === "$");
    if (i >= t.length) return false;
    if (seg === "+") {
      if (i === 0 && t[0].charAt(0) === "$") return false;
      continue;
    }
    if (seg !== t[i]) return false;
  }
  return t.length === f.length;
}

function isSparkplugTopic(topic) {
  return topic.indexOf("spBv1.0/") === 0 || /\\/(N|D)(BIRTH|DEATH|DATA|CMD)\\//.test("/" + topic + "/");
}

// Returns { topic, payload } or null when nothing is to be published.
function manifoldPipeline(inputTopic, input, now) {
  if (NEEDS_PLAIN_TOPIC && isSparkplugTopic(inputTopic)) return null; // refused: Manifold decodes these as Sparkplug B
  let topic = inputTopic;
  let payload = input;
  const env = envelopeOf(input);
  for (let i = 0; i < TRANSFORMS.length; i++) {
    const t = TRANSFORMS[i];
    if (t.type === "repath") {
      topic = applyTemplate(t.to || "{topic}", inputTopic);
    } else if (t.type === "pick") {
      if (payload && typeof payload === "object" && Array.isArray(t.fields)) {
        const next = {};
        for (let j = 0; j < t.fields.length; j++) if (t.fields[j] in payload) next[t.fields[j]] = payload[t.fields[j]];
        payload = next;
      }
    } else if (t.type === "rename") {
      if (payload && typeof payload === "object" && t.map && typeof t.map === "object") {
        const next = {};
        Object.keys(payload).forEach(function (k) { next[t.map[k] || k] = payload[k]; });
        payload = next;
      }
    } else if (t.type === "set") {
      if (t.values && typeof t.values === "object") {
        const next = payload && typeof payload === "object" ? Object.assign({}, payload) : { value: payload };
        payload = Object.assign(next, t.values);
      }
    } else if (t.type === "scale") {
      const mul = isFinite(Number(t.mul)) ? Number(t.mul) : 1;
      const add = isFinite(Number(t.add)) ? Number(t.add) : 0;
      if (t.field && payload && typeof payload === "object") {
        const v = Number(payload[t.field]);
        if (isFinite(v)) {
          payload = Object.assign({}, payload);
          payload[t.field] = v * mul + add;
        }
      } else {
        const v = Number(payload);
        if (isFinite(v)) payload = v * mul + add;
      }
    } else if (t.type === "numeric") {
      const v = t.field && payload && typeof payload === "object" ? Number(payload[t.field]) : Number(payload);
      if (!isFinite(v)) return null; // not a number: the pipeline drops the message
      payload = v;
    } else if (t.type === "envelope") {
      const src = env ? Number(env.t) : NaN;
      const q = env ? env.q : undefined;
      payload = {
        v: payload,
        t: isFinite(src) && src >= 946684800000 && src <= now + 86400000 ? src : now,
        q: q === 0 || q === 64 || q === 192 ? q : 192
      };
    }
  }
  if (SAME_BROKER && matchFilter(SOURCE_FILTER, topic)) return null; // loop guard: the output must not match the source filter
  if (typeof payload === "string") return null; // refused: Manifold publishes text without JSON quotes, this policy serialises JSON
  return { topic: topic, payload: payload };
}

function transform(publish, context) {
  const out = manifoldPipeline(publish.topic, publish.payload, Date.now());
  if (out !== null) {
    context.branches["${BRANCH}"].addPublish({ topic: out.topic, payload: out.payload });
  }
  return publish;
}
`;

function scriptFor(item, { missing }) {
  const route = item.config;
  const transforms = (route.transforms || []).filter((t) => ['repath', 'pick', 'rename', 'set', 'scale', 'numeric', 'envelope'].includes(t.type));
  const needsPlain = (route.transforms || []).some((t) => t.type === 'envelope' || t.type === 'sparkplugFlatten');
  const head = [
    `// HiveMQ Data Hub transformation script for Manifold pipeline ${JSON.stringify(item.name)}.`,
    '// NOT RUN AGAINST A REAL BROKER. This script has never been loaded into HiveMQ. Its syntax follows the',
    '// HiveMQ policy cookbooks (github.com/hivemq/hivemq-policy-cookbooks, commit f7d1becf); its logic was run in Node only.',
    `// Coverage: PARTIAL. Not translated: ${missing.join('; ')}.`,
    '',
    `const SOURCE_FILTER = ${JSON.stringify(String(route.source.filter))};`,
    `const SAME_BROKER = ${route.target.brokerId === route.source.brokerId};`,
    `const NEEDS_PLAIN_TOPIC = ${needsPlain};`,
    `const TRANSFORMS = ${JSON.stringify(transforms, null, 2)};`
  ];
  return `${head.join('\n')}\n${RUNTIME}`;
}

function translate(item) {
  const reasons = blockers(item);
  if (reasons.length) return none(item, reasons);
  const route = item.config;
  const sameBroker = route.target.brokerId === route.source.brokerId;
  const steps = [{ step: 'Source filter', status: 'translated', detail: `Policy matching.topicFilter "${route.source.filter}".` }];
  (route.transforms || []).forEach((t, i) => {
    if (t.type === 'sparkplugFlatten') {
      steps.push({ step: `Step ${i + 1} (sparkplugFlatten)`, status: 'not-translated', detail: 'Decoding Sparkplug B needs a protobuf schema and a different policy. The script publishes nothing for Sparkplug topics. For other topics the step changes nothing in Manifold either.' });
    } else {
      steps.push({ step: `Step ${i + 1} (${t.type})`, status: 'translated', detail: 'Same statements as the Manifold pipeline engine, in the script.' });
    }
  });
  steps.push({ step: 'Output topic', status: 'translated', detail: 'Built in the script from the levels of the input topic.' });
  steps.push({ step: 'Payload encoding', status: 'not-translated', detail: 'The policy deserialises and serialises JSON. A payload that is not JSON does not reach the script. A result that is text is not published, because Manifold writes text without JSON quotes and the policy cannot.' });
  steps.push({ step: 'QoS and retain', status: 'not-translated', detail: `Manifold publishes with QoS ${route.target.qos || 0}, retain ${Boolean(route.target.retain)}. The published examples of addPublish set only topic and payload, so the script sets neither. Check what your broker applies.` });
  steps.push(
    sameBroker
      ? { step: 'Loop guard (own source filter)', status: 'translated', detail: 'A result whose topic matches the source filter is not published.' }
      : { step: 'Delivery to the target broker', status: 'not-translated', detail: 'The pipeline reads one broker and publishes to another. The policy publishes on the broker it runs on.' }
  );
  const missing = steps.filter((s) => s.status === 'not-translated').map((s) => s.step);
  const id = `manifold-${item.id.replace(/[^A-Za-z0-9-]/g, '-')}`.slice(0, 64);
  const policy = {
    id,
    matching: { topicFilter: String(route.source.filter) },
    validation: { validators: [{ type: 'schema', arguments: { strategy: 'ALL_OF', schemas: [{ schemaId: `${id}-json`, version: 'latest' }] } }] },
    onSuccess: {
      pipeline: [
        { id: 'deserialize', functionId: 'Serdes.deserialize', arguments: { schemaVersion: 'latest', schemaId: `${id}-json` } },
        {
          id: 'manifold-pipeline',
          functionId: `fn:${id}:latest`,
          arguments: {},
          onBranch: [{ branchId: BRANCH, pipeline: [{ id: 'serialize-output', functionId: 'Serdes.serialize', arguments: { schemaVersion: 'latest', schemaId: `${id}-json` } }] }]
        },
        { id: 'serialize', functionId: 'Serdes.serialize', arguments: { schemaVersion: 'latest', schemaId: `${id}-json` } }
      ]
    },
    onFailure: { pipeline: [] }
  };
  return {
    item: item.key,
    kind: item.kind,
    name: item.name,
    status: STATUS.PARTIAL,
    verified: false,
    steps,
    reasons: [],
    inputs: ['JSON payloads (objects, arrays, numbers, true, false, null).'],
    refusedInputs: [
      'Payloads that are not JSON. They fail the policy\'s schema validation and do not reach the script.',
      'Inputs whose result is text (for example a JSON text payload that passes through unchanged). Nothing is published for them.',
      ...((route.transforms || []).some((t) => t.type === 'envelope' || t.type === 'sparkplugFlatten') ? ['Messages on Sparkplug B topics. Nothing is published for them.'] : [])
    ],
    differences: [
      ...DIFFERENCES,
      'The policy also passes the ORIGINAL message through Serdes.serialize, so the original is delivered as re-serialised JSON (same value, possibly different bytes). Manifold never changes the original message.',
      'What the broker does with a message that fails validation depends on the policy\'s onFailure pipeline, which is empty here.'
    ],
    policy,
    script: scriptFor(item, { missing }),
    schema: { description: 'Any JSON value. The Manifold pipeline accepts every JSON payload.' },
    ids: { policy: id, script: id, schema: `${id}-json` }
  };
}

function files(translations, stemOf) {
  const out = [];
  for (const t of translations.filter((x) => x.policy)) {
    const dir = `${TARGET.directory}/${stemOf(t.item)}`;
    out.push({ path: `${dir}/policy.json`, data: `${JSON.stringify(t.policy, null, 2)}\n` });
    out.push({ path: `${dir}/script.js`, data: t.script });
    out.push({ path: `${dir}/schema.json`, data: `${JSON.stringify(t.schema, null, 2)}\n` });
  }
  out.push({ path: `${TARGET.directory}/README.md`, data: readme(translations, stemOf) });
  return out;
}

const escapeCell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

function readme(translations, stemOf) {
  const L = [];
  L.push('# HiveMQ Data Hub', '');
  L.push('**NOT RUN AGAINST A REAL BROKER.** The policies and scripts in this folder have never been loaded into HiveMQ. Treat them as a draft: load them into a non-production broker and run the test vectors before you use them.', '');
  L.push('## What was checked and what was not', '');
  L.push(`- Syntax source: ${TARGET.verification.syntaxSource}`);
  L.push('- Checked: the logic of each script was run in Node against the test vectors of Manifold.');
  L.push('- Not checked: that Data Hub accepts the policy, the schema and the script; the QoS and retain flag of the message `addPublish` creates; how a scalar JSON payload (a bare number) is deserialised; what happens to a message that fails validation.');
  L.push('- Data Hub transformation scripts need HiveMQ 4.23 or later with a Data Hub licence, according to the cookbook repository.', '');
  L.push('Each folder holds a data policy (`policy.json`), a transformation script (`script.js`) and a JSON schema (`schema.json`). The policy matches the pipeline\'s source filter, deserialises the payload, runs the script, and serialises the result. The script leaves the original message as it is and adds one new message on the output topic.', '');
  L.push('## Coverage', '');
  L.push('| Item | Coverage | Folder |', '| --- | --- | --- |');
  for (const t of translations) L.push(`| ${t.kind} ${escapeCell(t.name)} | ${t.status}${t.policy ? ', not run' : ''} | ${t.policy ? `\`${stemOf(t.item)}/\`` : 'none'} |`);
  L.push('');
  for (const t of translations) {
    L.push(`### ${t.kind} "${t.name}": ${t.status}`, '');
    if (t.status === STATUS.NONE) {
      L.push('No policy is generated.', '');
      for (const r of t.reasons) L.push(`- ${r}`);
      L.push('');
      continue;
    }
    L.push('This policy is PARTIAL: the steps marked "not translated" are missing.', '');
    L.push('| Step | Result | Detail |', '| --- | --- | --- |');
    for (const s of t.steps) L.push(`| ${escapeCell(s.step)} | ${s.status === 'translated' ? 'translated' : 'NOT translated'} | ${escapeCell(s.detail)} |`);
    L.push('', 'Inputs the script handles:', '');
    for (const i of t.inputs) L.push(`- ${i}`);
    L.push('', 'Inputs for which nothing is published, although Manifold publishes:', '');
    for (const i of t.refusedInputs) L.push(`- ${i}`);
    L.push('', 'Other differences:', '');
    for (const d of t.differences) L.push(`- ${d}`);
    L.push('', 'Load it with the HiveMQ MQTT CLI, from the item\'s folder:', '');
    L.push('```sh');
    L.push(`mqtt hivemq schema create --id ${t.ids.schema} --type json --file schema.json`);
    L.push(`mqtt hivemq script create --id ${t.ids.script} --type transformation --file script.js`);
    L.push('mqtt hivemq data-policy create --file policy.json');
    L.push('```', '');
  }
  return `${L.join('\n')}\n`;
}

module.exports = { ...TARGET, translate, files, BRANCH };
