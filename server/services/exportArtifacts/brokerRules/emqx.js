'use strict';

const { STATUS, none, blockers, mayMatchSparkplug, topicTemplate, templateParts, DIFFERENCES } = require('./common');

/**
 * EMQX rule engine target: one rule per pipeline.
 *
 * The rule is `FOREACH jq('<program>', {topic, ts, payload}) DO item.topic, item.payload FROM
 * "<filter>"` with one republish action. The whole transform chain is one jq program, because jq
 * gives the same value model as the pipeline engine (JSON values, IEEE doubles, key order kept) and
 * lets the rule publish NOTHING for an input it cannot treat exactly like Manifold: the program
 * raises an error for those inputs, the rule run fails (EMQX counts it under "failed") and no
 * message is republished.
 *
 * Syntax and functions were taken from the EMQX 5.8 documentation (rule SQL: FOREACH/DO/FROM,
 * functions jq, map_put, json_decode; the republish action; POST /api/v5/rules) and the generated
 * rules were run against EMQX 5.8.6 open source. The rule SQL has no string escapes, so the jq
 * program holds no single quote: every literal is written as JSON with ' and non-ASCII characters
 * as \uXXXX.
 */

const TARGET = {
  id: 'emqx',
  name: 'EMQX rule engine',
  directory: 'brokers/emqx',
  verification: {
    runAgainstBroker: true,
    broker: 'EMQX 5.8.6 (open source edition)',
    syntaxSource: 'EMQX 5.8 documentation: rule SQL (FOREACH, DO, FROM), built-in functions (jq, map_put, json_decode), republish action, REST API POST /api/v5/rules',
    statement: 'Rules of this form were created in a real EMQX 5.8.6 through its REST API, sample messages were published, and the republished messages were compared with the outputs of Manifold. A rule in this export has not itself been run unless you run the test vectors against it.'
  }
};

/** A JS value as a jq (JSON) literal that is pure ASCII and holds no single quote. */
function lit(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff']/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** A finite JS number as a jq number literal. */
const numLit = (n) => (Object.is(n, -0) ? '0' : String(n));

const DEFS = {
  // JavaScript Number(x) for a JSON value: a number, or null for "not a number". Forms that jq
  // and JavaScript read differently raise an error instead.
  num: [
    'def num:',
    '  if type == "number" then .',
    '  elif type == "boolean" then (if . then 1 else 0 end)',
    '  elif type == "null" then 0',
    '  elif type == "string" then',
    '    if test("^\\\\s*[+-]?([0-9]+\\\\.?[0-9]*|\\\\.[0-9]+)([eE][+-]?[0-9]+)?\\\\s*$") then',
    '      (gsub("\\\\s"; "") | tonumber | if . >= 1.7976931348623157e308 or . <= -1.7976931348623157e308 then error("refused: number outside the double range") else . end)',
    // (jq 1.6 answers false for any regular expression tested on the empty string, hence the == "".)
    '    elif . == "" or test("^\\\\s+$") then 0',
    '    elif test("^\\\\s*(0[xXoObB]|[+-]?Infinity)") then error("refused: numeric text that is hexadecimal, octal, binary or Infinity")',
    '    else null end',
    '  elif type == "array" then error("refused: an array where a number is expected")',
    '  else null end;'
  ],
  // MQTT filter match, as Manifold does it (wildcards at the first level do not match $-topics).
  mm: [
    'def mm($f; $t; $i):',
    '  if ($f | length) == $i then ($t | length) == $i',
    '  elif $f[$i] == "#" then (($i == 0 and ($t[0] | startswith("$"))) | not)',
    '  elif ($t | length) <= $i then false',
    '  elif $f[$i] == "+" then (if $i == 0 and ($t[0] | startswith("$")) then false else mm($f; $t; $i + 1) end)',
    '  elif $f[$i] == $t[$i] then mm($f; $t; $i + 1)',
    '  else false end;'
  ],
  obj: ['def obj: if type == "array" then error("refused: a JSON array payload in a step that works on object fields") else . end;']
};

function topicExpr(template) {
  const parts = templateParts(template).map((p) => {
    if (p.lit !== undefined) return lit(p.lit);
    if (p.topic) return '$topic';
    if (p.rest !== undefined) return p.rest >= 1 ? `($seg[${p.rest - 1}:] | join("/"))` : '($seg[-1:] | join("/"))';
    return p.seg >= 1 ? `($seg[${p.seg - 1}] // "")` : '""';
  });
  return parts.length ? parts.join(' + ') : '""';
}

/** One transform step -> { jq, detail, status, uses: [def names] } (jq null: the step is a no-op). */
function stepProgram(t) {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  switch (t.type) {
    case 'repath':
      return { jq: null, status: 'translated', detail: 'The output topic is built from the levels of the input topic.' };
    case 'pick': {
      if (!Array.isArray(t.fields)) return { jq: null, status: 'translated', detail: 'No field list is set; the step changes nothing.' };
      const fields = t.fields.map((f) => lit(String(f)));
      const body = fields.length ? `. as $o | reduce (${fields.join(', ')}) as $f ({}; if ($o | has($f)) then .[$f] = $o[$f] else . end)` : '{}';
      return { jq: `obj | if type == "object" then (${body}) else . end`, uses: ['obj'], status: 'translated', detail: 'Keeps the listed fields.' };
    }
    case 'rename': {
      if (!isObj(t.map)) return { jq: null, status: 'translated', detail: 'No rename map is set; the step changes nothing.' };
      const map = {};
      for (const [k, v] of Object.entries(t.map)) if (v) map[k] = String(v);
      if (!Object.keys(map).length) return { jq: 'obj', uses: ['obj'], status: 'translated', detail: 'The rename map is empty; the step changes nothing.' };
      return { jq: `obj | if type == "object" then (${lit(map)} as $m | with_entries(.key |= ($m[.] // .))) else . end`, uses: ['obj'], status: 'translated', detail: 'Renames the listed fields.' };
    }
    case 'set': {
      if (!isObj(t.values)) return { jq: null, status: 'translated', detail: 'No values are set; the step changes nothing.' };
      return { jq: `obj | if type == "object" then . + ${lit(t.values)} else {value: .} + ${lit(t.values)} end`, uses: ['obj'], status: 'translated', detail: 'Adds the listed fields.' };
    }
    case 'scale': {
      const mul = Number.isFinite(Number(t.mul)) ? Number(t.mul) : 1;
      const add = Number.isFinite(Number(t.add)) ? Number(t.add) : 0;
      const calc = `($v * ${numLit(mul)} + ${numLit(add)})`;
      const whole = `(num as $v | if $v == null then . else ${calc} end)`;
      if (t.field) {
        const f = lit(String(t.field));
        return {
          jq: `obj | if type == "object" then (if has(${f}) then ((.[${f}] | num) as $v | if $v == null then . else .[${f}] = ${calc} end) else . end) else ${whole} end`,
          uses: ['obj', 'num'], status: 'translated', detail: `Field ${t.field}: value x ${mul} + ${add}.`
        };
      }
      return { jq: whole, uses: ['num'], status: 'translated', detail: `Value x ${mul} + ${add}.` };
    }
    case 'numeric': {
      const keep = 'if . == null then empty else . end';
      if (t.field) {
        const f = lit(String(t.field));
        return { jq: `obj | (if type == "object" then (if has(${f}) then (.[${f}] | num) else null end) else num end) | ${keep}`, uses: ['obj', 'num'], status: 'translated', detail: `Field ${t.field} becomes the payload; a value that is not a number produces no output.` };
      }
      return { jq: `num | ${keep}`, uses: ['num'], status: 'translated', detail: 'The payload becomes a number; a value that is not a number produces no output.' };
    }
    case 'envelope':
      return {
        jq: '{v: ., t: (if $tvq.t != null and $tvq.t >= 946684800000 and $tvq.t <= $now + 86400000 then $tvq.t else $now end), q: (if $tvq.q == 0 or $tvq.q == 64 or $tvq.q == 192 then $tvq.q else 192 end)}',
        uses: ['tvq'], status: 'translated', detail: 'Wraps the payload as {v, t, q}; t and q come from an input {v,t,q} envelope when it carries them, else the arrival time and 192.'
      };
    case 'sparkplugFlatten':
      return {
        jq: null, uses: ['sparkplug'], status: 'not-translated',
        detail: 'Decoding Sparkplug B (protobuf) needs the spb_decode function, which the open source edition of EMQX does not have. The rule raises an error for Sparkplug topics, so it republishes nothing for them. For other topics the step changes nothing in Manifold either.'
      };
    default:
      return { jq: null, status: 'translated', detail: `Unknown step type "${t.type}": Manifold passes the message through unchanged, and so does the rule.` };
  }
}

function buildProgram(route) {
  const transforms = Array.isArray(route.transforms) ? route.transforms : [];
  const filter = String(route.source.filter);
  const template = topicTemplate(transforms);
  const steps = transforms.map((t, i) => ({ index: i, type: t.type, ...stepProgram(t) }));
  const uses = new Set(steps.flatMap((s) => s.uses || []));
  const sameBroker = route.target.brokerId === route.source.brokerId;
  const lines = [];
  for (const name of ['num', 'obj']) if (uses.has(name)) lines.push(...DEFS[name]);
  if (sameBroker) lines.push(...DEFS.mm);
  lines.push('.topic as $topic | .ts as $now | .payload as $raw');
  lines.push('| ($topic | split("/")) as $seg');
  const refused = [];
  if ((uses.has('tvq') || uses.has('sparkplug')) && mayMatchSparkplug(filter)) {
    lines.push('| (if ($topic | startswith("spBv1.0/")) or (("/" + $topic + "/") | test("/(N|D)(BIRTH|DEATH|DATA|CMD)/")) then error("refused: a Sparkplug B topic") else . end)');
    refused.push('Messages on Sparkplug B topics (topics that start with spBv1.0/ or hold a level NBIRTH, DBIRTH, NDATA, DDATA, NDEATH, DDEATH, NCMD or DCMD). Manifold decodes them as protobuf.');
  }
  if (/\{topic\}|\{\d+-\}/.test(template)) {
    lines.push('| (if ($topic | test("[{}]")) then error("refused: a topic that holds a brace") else . end)');
    refused.push('Messages whose topic holds { or }.');
  }
  // Manifold treats text that holds U+FFFD as binary; jq receives invalid UTF-8 with U+FFFD in place of the bad bytes.
  lines.push('| (if ($raw | test("\\ufffd")) then error("refused: a payload that is not UTF-8 text") else . end)');
  // Decode like the Manifold intake: JSON when the text can start a JSON value and parses, else the text itself.
  // The parse result is collected into an array before it is used: in jq 1.6 a `try` also catches errors
  // raised later in the program while its body can still produce output, which would turn a refusal into a wrong result.
  lines.push('| (if ($raw | test("^[ \\\\t\\\\n\\\\r]*[\\\\[{\\"0-9tfn-]")) then');
  lines.push('     (if ($raw | test("(^|[\\\\[,:\\\\s])-?(NaN|Infinity)")) then error("refused: NaN or Infinity in the payload") else ([$raw | fromjson?] | if length == 0 then $raw else .[0] end) end)');
  lines.push('   else $raw end) as $in');
  lines.push('| (if ([$in | .. | numbers | select(. >= 1.7976931348623157e308 or . <= -1.7976931348623157e308)] | length) > 0 then error("refused: number outside the double range") else . end)');
  refused.push('Payloads that are not valid UTF-8 text (binary payloads).');
  refused.push('JSON payloads that hold the bare tokens NaN or Infinity, or a number outside the range of a double.');
  if (uses.has('tvq')) {
    lines.push('| ($in | if type == "object" and has("v") and ((keys - ["v", "t", "q"]) | length) == 0 then');
    lines.push('     {t: (.t | if type == "number" and . > 0 then . elif type == "string" then error("refused: a text timestamp in a {v,t,q} envelope") else null end), q: (.q | if type == "number" and . >= 0 then . else null end)}');
    lines.push('   else {t: null, q: null} end) as $tvq');
    refused.push('Input envelopes {v,t,q} whose t is text (for example an ISO 8601 date). Manifold parses such dates; the rule does not.');
  }
  if (uses.has('obj')) refused.push('JSON array payloads (the pipeline has a step that works on object fields).');
  if (uses.has('num')) refused.push('Values to convert that are numeric text that is hexadecimal, octal, binary or Infinity, or an array.');
  lines.push('| $in');
  for (const s of steps) if (s.jq) lines.push(`| (${s.jq})`);
  lines.push(`| {topic: (${topicExpr(template)}), payload: (if type == "string" then . else tojson end)}`);
  if (sameBroker) lines.push(`| select(mm(${lit(filter.split('/'))}; (.topic | split("/")); 0) | not)`);
  return { program: lines.join('\n'), steps, refused, template };
}

function translate(item) {
  const reasons = blockers(item);
  if (reasons.length) return none(item, reasons);
  const route = item.config;
  const built = buildProgram(route);
  if (built.program.includes("'")) return none(item, ['The rule could not be written without a single quote, which rule SQL cannot escape.']);
  const sameBroker = route.target.brokerId === route.source.brokerId;
  const steps = [
    { step: 'Source filter', status: 'translated', detail: `FROM "${route.source.filter}".` },
    ...built.steps.map((s) => ({ step: `Step ${s.index + 1} (${s.type})`, status: s.status, detail: s.detail })),
    { step: 'Output topic', status: 'translated', detail: `Built from the template ${built.template}.` },
    { step: 'Payload encoding', status: 'translated', detail: 'A text result is published as it is, any other result as compact JSON.' },
    { step: 'QoS and retain', status: 'translated', detail: `Republish with QoS ${route.target.qos || 0}, retain ${Boolean(route.target.retain)}.` },
    sameBroker
      ? { step: 'Loop guard (own source filter)', status: 'translated', detail: 'A result whose topic matches the source filter is not republished.' }
      : { step: 'Delivery to the target broker', status: 'not-translated', detail: 'The pipeline reads one broker and publishes to another. The republish action publishes on the broker the rule runs on. Sending the result to a second broker needs an MQTT bridge or connector, which is not generated.' }
  ];
  const missing = steps.filter((s) => s.status === 'not-translated');
  const status = missing.length ? STATUS.PARTIAL : STATUS.FULL;
  const sql = `FOREACH jq('\n${built.program}\n', map_put('topic', topic, map_put('ts', timestamp, map_put('payload', payload, json_decode('{}')))))\nDO item.topic as out_topic, item.payload as out_payload\nFROM "${route.source.filter}"`;
  const description = `${status === STATUS.PARTIAL ? `PARTIAL (not translated: ${missing.map((m) => m.step).join('; ')}). ` : ''}Generated by Manifold from pipeline "${item.name}".`;
  const rule = {
    name: `manifold_${item.id.replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 64),
    description: description.slice(0, 500),
    // A partial rule does not do everything the pipeline does: it is created switched off.
    enable: status === STATUS.FULL,
    sql,
    actions: [{ function: 'republish', args: { topic: '${out_topic}', payload: '${out_payload}', qos: route.target.qos || 0, retain: Boolean(route.target.retain) } }]
  };
  return {
    item: item.key,
    kind: item.kind,
    name: item.name,
    status,
    steps,
    reasons: [],
    inputs: ['UTF-8 text payloads: JSON documents (objects, numbers, text, true, false, null) and plain text that is not JSON.'],
    refusedInputs: built.refused,
    differences: DIFFERENCES,
    rule,
    program: built.program
  };
}

/** Files of this target for a set of translations: -> [{ path, data }]. */
function files(translations, stemOf) {
  const out = [];
  const emitted = translations.filter((t) => t.rule);
  const rules = [];
  for (const t of emitted) {
    const stem = stemOf(t.item);
    const head = [
      `-- EMQX rule for Manifold pipeline "${t.name}"`,
      `-- Coverage: ${t.status.toUpperCase()}${t.status === STATUS.PARTIAL ? ` - not translated: ${t.steps.filter((s) => s.status === 'not-translated').map((s) => s.step).join('; ')}` : ''}`,
      `-- Action: republish, topic \${out_topic}, payload \${out_payload}, QoS ${t.rule.actions[0].args.qos}, retain ${t.rule.actions[0].args.retain}`,
      '-- The lines below are the rule SQL. Lines that start with -- are comments for the reader; leave them out when you paste.'
    ];
    out.push({ path: `${TARGET.directory}/${stem}.sql`, data: `${head.join('\n')}\n${t.rule.sql}\n` });
    rules.push({ file: `${stem}.sql`, item: t.item, coverage: t.status, rule: t.rule });
  }
  out.push({
    path: `${TARGET.directory}/rules.json`,
    data: `${JSON.stringify({ format: 1, target: TARGET.id, apply: 'POST each `rule` object to /api/v5/rules of the EMQX REST API.', rules }, null, 2)}\n`
  });
  out.push({ path: `${TARGET.directory}/README.md`, data: readme(translations, stemOf) });
  return out;
}

function readme(translations, stemOf) {
  const L = [];
  L.push('# EMQX rule engine', '');
  L.push('This folder holds one EMQX rule per exported pipeline. Each rule reads the pipeline\'s source filter, applies the same steps and republishes the result.', '');
  L.push('## What was checked', '');
  L.push(`${TARGET.verification.statement}`, '');
  L.push(`Syntax source: ${TARGET.verification.syntaxSource}.`, '');
  L.push('The rules use the `jq` function of the rule engine. It is part of EMQX 5; check that your version has it before you rely on a rule (`SELECT jq(\'.\', payload) FROM "t/#"` in the dashboard\'s SQL test).', '');
  L.push('## Coverage', '');
  L.push('| Item | Coverage | File |', '| --- | --- | --- |');
  for (const t of translations) L.push(`| ${t.kind} ${escapeCell(t.name)} | ${t.status} | ${t.rule ? `\`${stemOf(t.item)}.sql\`` : 'none'} |`);
  L.push('');
  for (const t of translations) {
    L.push(`### ${t.kind} "${t.name}": ${t.status}`, '');
    if (t.status === STATUS.NONE) {
      L.push('No rule is generated.', '');
      for (const r of t.reasons) L.push(`- ${r}`);
      L.push('');
      continue;
    }
    if (t.status === STATUS.PARTIAL) L.push('This rule is PARTIAL. It does not do everything the pipeline does, so it is created switched off (`"enable": false`). Read the steps marked "not translated" before you switch it on.', '');
    L.push('| Step | Result | Detail |', '| --- | --- | --- |');
    for (const s of t.steps) L.push(`| ${escapeCell(s.step)} | ${s.status === 'translated' ? 'translated' : 'NOT translated'} | ${escapeCell(s.detail)} |`);
    L.push('', 'Inputs the rule treats like Manifold:', '');
    for (const i of t.inputs) L.push(`- ${i}`);
    L.push('', 'Inputs the rule refuses. For these the jq program raises an error, the rule run counts as failed in the EMQX metrics, and nothing is republished. Manifold does process them, so check whether your data holds any:', '');
    for (const i of t.refusedInputs) L.push(`- ${i}`);
    L.push('');
  }
  if (translations.some((t) => t.rule)) {
    L.push('## Differences that are not steps', '');
    for (const d of DIFFERENCES) L.push(`- ${d}`);
    L.push('');
    L.push('## Apply a rule', '');
    L.push('With the REST API (an API key from the dashboard, used as basic authentication):', '');
    L.push('```sh', 'jq -c \'.rules[0].rule\' rules.json | curl -u "$EMQX_API_KEY:$EMQX_API_SECRET" -H "Content-Type: application/json" -X POST -d @- http://EMQX_HOST:18083/api/v5/rules', '```', '');
    L.push('In the dashboard: open Integration, Rules, Create. Paste the SQL of the `.sql` file (without the comment lines). Add the action "Republish" with topic `${out_topic}`, payload `${out_payload}` and the QoS and retain values named at the top of the file.', '');
    L.push('## Check a rule', '');
    L.push('Use `vectors/vectors.json` when the export includes samples: publish each `input` to the broker and compare what arrives on the output topic with `expected`. Compare JSON payloads as JSON values (key order and number spelling such as `5` and `5.0` do not matter). Fields listed under `arrivalTime` hold the broker\'s clock and differ from the sample.', '');
  }
  return `${L.join('\n')}\n`;
}

const escapeCell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

module.exports = { ...TARGET, translate, files, buildProgram, lit };
