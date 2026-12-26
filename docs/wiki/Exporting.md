# Exporting

An export is a ZIP archive that describes mappings, pipeline routes and models you have built in
Manifold, so that an engineer can build the same behaviour in another system, or load the items into
another Manifold. It holds three kinds of artifact and a set of test vectors:

| Artifact | What it is | Who uses it |
| --- | --- | --- |
| **Spec pack** | Topic tree, tag list (CSV), JSON Schemas, an AsyncAPI document and a written specification | Anyone. It needs no Manifold and no particular broker |
| **Manifold bundle** | The selected items as one JSON file another Manifold imports | Someone who runs a second Manifold (test to production, site to site) |
| **Broker rule configs** | Rule configurations for the EMQX rule engine and HiveMQ Data Hub | Someone who wants the broker to do the reshaping |
| **Test vectors** | Sample input messages and the exact messages Manifold publishes for them | Whoever has to prove the copy behaves the same |

An export reads settings and the topic store. It changes no setting, publishes nothing and opens no
connection. Only the bundle import changes settings.

## Making an export

1. Open **Pipelines** (routes and models) or **Tags** (mappings).
2. Click **Export** in the page header to start with every item of that page ticked, or the export
   button in the row of one item to start with that item only.
3. In the dialog, tick the items (mappings, routes and models can be mixed), the artifacts and the
   brokers, and decide whether samples are included.
4. Read the **Preview**: the files the archive will hold, per broker what was translated for each
   item and what was not, and the warnings.
5. Click **Download ZIP**.

Exporting needs an administrator session: a viewer session gets `403` from every `/api/exports`
route and sees the buttons disabled. The same is available over REST (`GET /api/exports`,
`POST /api/exports/preview`, `POST /api/exports/download`) and, for listing and preview, as the MCP
tools `exports_list` and `export_preview`.

```bash
curl -X POST http://localhost:5000/api/exports/download \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $MANIFOLD_AUTH_TOKEN" \
  -d '{"selection":{"pipelines":["<route id>"],"models":["<model id>"]},"includeSamples":true}' \
  -o manifold-export.zip
```

The request body:

| Field | Meaning | Default |
| --- | --- | --- |
| `selection` | `{ "mappings": [ids], "pipelines": [ids], "models": [ids] }`, at least one id, at most 200 in total | required |
| `artifacts` | Any of `spec`, `bundle`, `brokers` | all three |
| `brokerTargets` | Any of `emqx`, `hivemq` | both |
| `includeSamples` | Include test vectors | `true` |
| `maxSamples` | Captured samples per item, 1 to 200 | 20 |
| `samples` | Your own inputs per item, in place of captured ones (see [Test vectors](#test-vectors)) | none |

## What the archive holds

```text
README.md                     what is inside, the coverage table, every warning
manifest.json                 the selection, every file with its SHA-256, coverage, warnings
spec/specification.md         per item: inputs, the rule in words, outputs, notes
spec/topic-tree.txt           the output topics as a tree
spec/tags.csv                 one row per published value
spec/asyncapi.json            AsyncAPI 3.0.0: output channels and the input channels they read
spec/schemas/*.schema.json    JSON Schema (2020-12), one per distinct payload shape
spec/sparkplug.json           only for Sparkplug B output: groups, nodes, devices, metrics
vectors/README.md             the vector format
vectors/vectors.json          sample inputs and expected outputs
bundle/manifold-bundle.json   the Manifold bundle
brokers/coverage.json         per broker, item and step: translated or not, and why
brokers/emqx/                 README.md, rules.json, one .sql per translated route
brokers/hivemq/               README.md, one folder per route: policy.json, script.js, schema.json
```

The archive is an ordinary ZIP. Any unzip tool reads it.

### Secrets and plant data

- **No credentials.** Passwords, tokens, keys, certificates, passwords inside URLs and webhook
  addresses are blanked by the same redaction the settings export uses. Connections appear by name
  only, never with an address. When redaction blanks a field of an exported item (for example a
  `set` step that writes a field called `token`), the export says which field, and no broker rule is
  generated for that item, because a rule built from the blanked value would not do what Manifold
  does.
- **Samples are plant data.** Test vectors hold real topics and real values captured from your
  brokers and devices. The dialog, the archive's `README.md` and `vectors/README.md` say so. Untick
  **Include sample inputs and outputs** (or send `"includeSamples": false`) to leave them out; the
  archive then holds configuration and descriptions only.
- Fields with credential-like names inside a sample payload (`password`, `token`, `apiKey` and so
  on) are blanked before the sample is run, so the expected output belongs to the blanked input that
  is shown. Redaction goes by field name. A secret stored under an ordinary name, or inside free
  text, is not recognised: read the samples before you send the archive to someone else.

## Spec pack

`spec/specification.md` is the document to start with. For every item it lists the inputs, states
the rule as numbered sentences ("Step 2 (scale). The value is multiplied by 0.1"), lists the
outputs with QoS, retain flag and schema, and notes what a reimplementation must know: whether the
item keeps state between messages, the loop guard, and the intake that reads only the newest
message when a topic receives several within 100 ms.

`spec/tags.csv` has one row per published value with these columns: `item_kind`, `item_name`,
`broker`, `output_topic`, `topic_is_pattern`, `member`, `source`, `payload_format`, `data_type`,
`unit`, `scale`, `offset`, `precision`, `limits`, `range_min`, `range_max`, `deadband`,
`description`, `quality`, `timestamp`, `retain`, `qos`. A route whose output topic is built from the
input topic has one row with a pattern such as `acme/{level2}/{levels4plus}` and
`topic_is_pattern` = `yes`. Text cells that start with `=`, `+`, `-` or `@` are prefixed with `'` so a
spreadsheet does not run them as formulas.

`spec/asyncapi.json` names a placeholder host (`broker.invalid`) for each broker, because the export
holds no addresses. Output channels are `send` operations with the MQTT QoS and retain binding;
the topics an item reads are `receive` operations.

When a mapping publishes Sparkplug B, its payload is protobuf, so there is no JSON Schema for it.
`spec/sparkplug.json` lists the group, edge node and device ids, the topics
(`spBv1.0/<group>/DDATA/<node>/<device>` and the birth and death topics) and every metric with its
Sparkplug datatype and engineering unit.

## Test vectors

A test vector is one input message together with every message Manifold publishes because of it.
The expected messages are produced by running the input through the pipeline, model and mapping
engine code that runs in Manifold, on a private copy that publishes nowhere. They are not computed
by a second implementation, so they cannot disagree with the running system.

```json
{
  "id": "pipeline-raw-temps-to-uns-1",
  "input": { "kind": "mqtt", "broker": "broker:plant", "topic": "plant/dallas/raw/line4/filler/temp",
             "qos": 1, "retain": true, "payloadEncoding": "json", "payload": 215, "payloadText": "215",
             "timestamp": 1798272685613, "source": "captured" },
  "expected": [
    { "kind": "mqtt", "broker": "broker:plant", "topic": "acme/dallas/line4/filler/temperature",
      "qos": 1, "retain": true, "payloadEncoding": "json",
      "payload": { "v": 21.5, "t": 1798272685613, "q": 192 },
      "payloadText": "{\"v\":21.5,\"t\":1798272685613,\"q\":192}", "arrivalTime": ["/t"] }
  ]
}
```

- `payloadEncoding` says how `payload` is written: `json` (a JSON value, with the exact wire text in
  `payloadText`), `utf8` (text) or `base64` (bytes; binary payloads and Sparkplug B).
- `expected` is empty when Manifold publishes nothing; `note` then says why (the value did not
  change, the message was dropped by a step, the loop guard stopped it).
- A pipeline's vectors are **independent**: each case stands alone. A model's and a mapping's are a
  **sequence**: apply them in order from an empty state, because the output depends on what came
  before. `startup` lists what a mapping publishes before any input (`_meta`, `_status`).
- `volatile` lists fields that hold the time of the run (a model's `_ts`); do not compare them.
  `arrivalTime` lists fields that hold the arrival time of the input; a replay puts its own receive
  time there.
- Compare JSON payloads as JSON values: key order, white space and `5` against `5.0` do not matter.

Inputs come from the live topic store: for each item, the latest message of each topic it reads, up
to `maxSamples`. An item that is switched off still gets vectors. When no message has been seen on
its inputs, the export says so in a warning and holds no vectors for that item. To test specific
cases, send your own inputs:

```json
{ "selection": { "pipelines": ["<id>"] },
  "samples": { "pipeline:<id>": [
    { "topic": "plant/dallas/raw/line4/filler/temp", "payload": "215" },
    { "topic": "plant/dallas/raw/line4/filler/temp", "payload": "AP8=", "payloadEncoding": "base64" } ] } }
```

For a mapping that reads a device or an OPC UA server, a supplied sample is a tag value:
`{ "address": "temp", "value": 21.5, "quality": 192, "timestamp": 1767268800000 }`.

## Manifold bundle

`bundle/manifold-bundle.json` holds the selected mappings, routes and models, and the contracts
whose filter covers one of their output topics. It is built by the settings export
([configuration as code](Operations#configuration-as-code)) restricted to those items, so it is redacted the same way. It holds
no brokers, historians, devices or OPC UA connections. Instead it lists each one the items depend
on: kind, name, and which item uses it for what.

### Importing a bundle

1. On the target Manifold open **Pipelines** or **Tags** and click **Import bundle**.
2. Choose `manifold-bundle.json`, or the whole export ZIP.
3. Under **Connections**, choose for every connection of the bundle the connection of this instance
   it stands for. A connection with the same id, or the only one with the same name, is preselected. When this instance has no
   connection of a needed kind, the dialog says which one is missing; add it first.
4. If items with the same id already exist, choose **Add as copies** (the stored items are not
   touched) or **Replace the stored items** (overwritten; stored credentials are kept).
5. Click **Import switched off**.

Rules of the import:

- **All or nothing.** Every dependency must be mapped to an existing connection, and every item must
  pass the same validation as when it is saved in its editor (filter syntax, loop checks, historian
  type). If anything fails, nothing is stored and the answer lists every problem.
- **Imported items are switched off.** A route does not route, a model does not publish and a
  mapping does not read or publish until you turn it on. This holds for replaced items too.
- The import needs an admin session and is recorded in the audit log.
- A mapping that reads an IoT device detected on a broker needs that device to be detected on the
  target under the same id. Detection settings are not part of a bundle.

Over REST: `POST /api/exports/bundle/inspect` with `{ "bundle": ... }` returns the items, the
dependencies with the candidates on this instance, and what is missing.
`POST /api/exports/bundle/import` takes
`{ "bundle": ..., "mapping": { "broker:plant": "<local id>" }, "existing": "copy" | "replace" }`.
A request is limited to 10 MB.

The settings backup under **Settings, Configuration** is a different file: it holds the whole
configuration, is imported by id without a mapping step, and its items keep their enabled state.

## Broker rule configs

A broker rule can do what a pipeline route does: read a filter, change the topic and the payload,
publish the result. For every exported item and broker the export states the coverage:

- **Full**: every step is translated.
- **Partial**: a configuration is generated, labelled PARTIAL in the file, with the steps that are
  not translated listed. A partial EMQX rule is created disabled.
- **None**: nothing is generated, and the reason is given.

The export never generates a configuration that it knows behaves differently without saying so.
Where a rule cannot handle an input the way Manifold does, the rule refuses that input: it
publishes nothing for it and the broker logs a rule failure. The refused inputs are listed in the
README of each broker folder and in `brokers/coverage.json`.

| | EMQX rule engine | HiveMQ Data Hub |
| --- | --- | --- |
| Routes with `repath`, `pick`, `rename`, `set`, `scale`, `numeric`, `envelope` | Full | Partial |
| Not translated | Nothing, for those steps | QoS and retain of the new message; payloads and results that are not JSON |
| `sparkplugFlatten` step | Partial (the rule refuses Sparkplug topics) | Partial |
| Route to a second broker | Partial (the rule publishes on its own broker; add a bridge) | Partial |
| Route into a historian | None | None |
| Models and mappings | None: they keep state between messages (latest values, report by exception) | None |
| Item with a field blanked by redaction | None | None |
| Run against a real broker | Yes, EMQX 5.8.6 | **No** |

### EMQX

`brokers/emqx/rules.json` holds one rule per route in the form the EMQX REST API accepts
(`POST /api/v5/rules`); the `.sql` files hold the same SQL for pasting into the dashboard, with the
republish action in the comment above it. A rule is one `FOREACH jq(...)` statement over the
route's source filter with a `republish` action. It needs the `jq` function of the EMQX 5 rule
engine.

Inputs a generated rule refuses: Sparkplug B topics, topics that contain `{` or `}`, payloads that
are not valid UTF-8, JSON with the bare tokens `NaN` or `Infinity` or a number outside the double
range, envelopes whose `t` is a date in text form, numeric text in hexadecimal, octal or binary,
and array payloads in a step that works on object fields.

Differences that remain and are listed in the export: a rule processes every message, while
Manifold reads only the newest when a topic receives several within 100 ms; a rule has no limit on
hops through several rules; an arrival time is the broker's clock; and a rule sees the bytes as
published, without any payload codec bound in Manifold.

What was checked: rules of this form were created in a real EMQX 5.8.6 through its API, sample
messages were published, and what the broker republished was compared with what the pipeline
engine publishes. The CI job *Server (real EMQX + InfluxDB)* repeats this for three routes on every
change. The particular rule in your export has not been run until you run the test vectors
against it.

### HiveMQ Data Hub

Each route gets a data policy (`policy.json`), a transformation script (`script.js`) and a JSON
schema (`schema.json`), with the CLI commands to load them in the README.

**The HiveMQ output has not been run against a real broker.** Its syntax follows the published
HiveMQ policy cookbooks; the logic of each script was run in Node against the test vectors. Whether
Data Hub accepts the policy, which QoS and retain flag the new message gets, and how a bare number
is deserialised are not confirmed. The export says this in `README.md`, in the header of every
script, in `brokers/coverage.json` and in the warnings. Load the policies into a non-production
broker and run the test vectors before you use them.

## Checking a copy

1. Start the other system with an empty state.
2. For each item in `vectors/vectors.json`, publish every `input` in order and collect what the
   system publishes.
3. Compare with `expected`: same topics, same QoS and retain flag, equal payloads, skipping
   `volatile` fields.

## Limits

- Broker rule configs exist for EMQX and HiveMQ only, and only for pipeline routes that publish to
  MQTT. A model or a mapping must be rebuilt from the spec pack, or run in a Manifold.
- Vectors cover the inputs that were captured or supplied. They do not prove behaviour for inputs
  that are not in them.
- A mapping's vectors start from an empty state. Timed behaviour (heartbeat republish, a model's
  interval mode, stale quality after a timeout) is described in the specification and is not in the
  vectors.
- The JSON Schemas describe the shape Manifold publishes. For a route that forwards arbitrary JSON
  the schema says only "a JSON object".
- An export is built in memory. Up to 200 items and 200 samples per item are accepted.
