# Known issues

What is still open in Manifold 1.2.0 and on `main`. Exports are on `main` and not in 1.2.0. Fixed defects are in the
[CHANGELOG](../CHANGELOG.md); how to report a security problem is in [SECURITY.md](../SECURITY.md).

## Not verified

- **No driver and no IoT-over-MQTT convention has run against real hardware.** Every driver was
  checked only against simulators written with it; every driver except Modbus TCP is marked
  experimental. The procedure for engineers with devices is
  [Verifying on real hardware](wiki/Verifying-on-Real-Hardware.md).
- **OPC UA was verified only against node-opcua's server**, not against Kepware, S7-1500,
  Ignition or Prosys, and not with tens of thousands of monitored items.
- **WebGL and 3D graphs ran only on a software renderer** (SwiftShader in headless Chromium);
  there is no real-GPU performance data.
- **No screen-reader or manual keyboard audit.** Accessibility is checked automatically (axe on
  every route in both themes, `client/e2e/`) and by the keyboard paths the specs drive.
- **The public test-broker presets** on the broker form (EMQX, HiveMQ, Mosquitto): their host names
  and ports have not been checked against the operators' current documentation.
- **Nobody has installed the published image or archives on a real machine.** The release workflow
  ran end to end for `v1.1.0` and `v1.2.0`: the image is on GHCR and the archives match `SHA256SUMS`
  ([RELEASING](RELEASING.md)).
- **The service installers have not been run on their target systems.**
  - Windows: `service/windows/` has never been run on Windows, and the PowerShell scripts have not
    been syntax-checked.
  - macOS: `service/macos/` has never been run on macOS.
  - Linux: `service/linux/manifold.service` passed `systemd-analyze verify` and
    `systemd-analyze security`, and `install.sh` was checked with shellcheck and its `--dry-run`
    mode. Neither has run under a real systemd.
  - Docker: the image's tini init and `/ready` health check, and `service/docker/compose.yml`, have
    not been run under a Docker daemon. The compose file was checked with `docker compose config`,
    and the server was run as an unprivileged user with a read-only app folder, as the container
    runs it.
- **A power cut was not tested.** The crash test kills the process (SIGKILL); surviving a power cut
  relies on the same fsync and directory fsync, and on a disk that does not acknowledge writes it
  has only cached.
- **The outbound proxy was tested only against a simulator.** `MANIFOLD_PROXY` was checked with an
  in-process HTTP CONNECT proxy (plain and TLS, Basic authentication, refusals, hangs and drops),
  not against Squid, Zscaler, another corporate proxy appliance or a real cloud broker. TimescaleDB
  through the proxy was checked against a stand-in that speaks only the PostgreSQL start-up
  exchange.
- **Exported HiveMQ Data Hub configs have not been run against a real broker.** The policies and
  scripts follow the HiveMQ policy cookbooks repository (commit f7d1becf, August 2024), not the
  HiveMQ documentation. Only the logic of the scripts was run, in Node, against the test vectors.
  Whether Data Hub accepts them, and which QoS and retain flag the new message gets, is unknown.
  Every export says so ([Exporting](wiki/Exporting.md#hivemq-data-hub)).
- **Exported EMQX rules were run only against EMQX 5.8.6, open source edition.** Other EMQX versions,
  EMQX Enterprise and EMQX Cloud were not tried. The rules need the rule engine's `jq` function.
- **The exported AsyncAPI document and JSON Schemas were validated once, by hand**, against the
  AsyncAPI 3.0.0 schema and a JSON Schema 2020-12 validator. No test in the repository repeats that
  validation; the tests check structure and that every `$ref` resolves.
- **Reading a bundle out of an export ZIP in the browser** was run in headless Chromium only.
- **Timebase details beyond writes and read-back are unconfirmed**: ordering of old samples, the
  shape of a Bad sample without a value, the 500 ms resolution, quality codes and batch limits
  (`server/services/historians.js`). Authentication is also unconfirmed: the CI container runs
  unauthenticated, so the `apiKey` to `Authorization: Bearer` mapping has not been used against a
  secured instance. CI uses Timebase 1.3.4; 2.x is current.
- **Shared subscriptions under load.** Intake through `$share/<group>/<filter>` subscribes
  correctly in the tests; load balancing across several Manifold instances has not been observed.

## Behaviour to know

- **A pipeline historian target stores an envelope payload as JSON text.** Add a `numeric`
  transform with `field: "v"` to store the number (`server/services/pipelineEngine.js`). A
  mapping's direct historian target is not affected.
- **Retained cleanup is bounded** to 20,000 recorded topics per broker; the rest is counted and not
  cleaned automatically.
- **Idle topics are never evicted by default**, so a broker with an unbounded set of topic names
  eventually reaches the topic cap; set `MANIFOLD_TOPIC_IDLE_TTL_MS` ([Operations](wiki/Operations.md)).
- **Not supported:** CoAP over DTLS (`coaps://`) and HTTP digest authentication.
- **The WebSocket path defaults to `/mqtt`** (`wsPath`, the EMQX and HiveMQ convention). Mosquitto's
  WebSocket listener uses no path, so set `wsPath` for such a broker.
- **Outbound proxy limits** ([Operations](wiki/Operations.md#behind-a-proxy)): HTTP CONNECT with Basic
  authentication only. No SOCKS, no NTLM or Kerberos (Negotiate) proxy authentication, no PAC
  files, and `HTTPS_PROXY`/`HTTP_PROXY` are not read. **OPC UA never uses the proxy** (the client
  library opens its own socket), so an OPC UA server reachable only through the proxy does not
  connect. Modbus TCP, S7, EtherNet/IP, the UDP drivers and Discovery scans are always direct. The
  settings are read at start; a change needs a restart.
- **Historian points still in memory are lost on a hard kill or a power cut.** Store-and-forward
  protects a point from the moment it is in the spill files on disk; before that it waits in memory
  for the next flush (every 2 s, or up to 5,000 points per historian while a write to a slow
  historian is in flight). A clean stop and a fatal-error exit write them to disk first; SIGKILL, an
  OOM kill or a power cut lose them. In the kill test (a kill every 1 to 4 s) that was about 40% of
  the points published, all of them points that had not reached the disk.
- **Windows: stopping the scheduled task is a hard stop** (Windows has no SIGTERM), so the point above
  applies to every stop; NSSM or WinSW give a graceful stop ([Operations](wiki/Operations.md#windows)).

- **An exported broker rule refuses inputs it cannot treat as Manifold does.** For binary payloads,
  Sparkplug topics, `NaN` or `Infinity` in JSON, dates in text form inside an envelope and a few
  more, the rule publishes nothing and the broker logs a rule failure, where Manifold would have
  published. The list is in the README of each broker folder of an export. A rule also processes
  every message, while Manifold reads only the newest when a topic receives several within 100 ms.
- **Secret redaction in exports goes by field name.** A credential stored under an ordinary name,
  or inside free text of a sample payload, is not recognised. Read the samples before sharing an
  export, or export without samples.
- **Test vectors do not cover timed behaviour**: a mapping's heartbeat, a model's interval mode and
  stale quality after a timeout are described in the specification only.

## Open UI issues

- **Wide tables scroll their row actions out of view** on tablets (1024 px with the sidebar open)
  and phones: Brokers, Routes, Historians, Recorder, Codecs, Mappings, Profiles, OPC UA, Alert
  rules. Alerts and Devices switch to cards; the others do not.
- **Overview, Connections:** the Type column mixes driver ids (`modbus-tcp`) with labels (`OPC UA`,
  `MQTT`) (`client/src/pages/Overview.jsx`, `ConnectionsPanel`).
- **Touch targets on phones:** row checkboxes and sortable headers are 16 px, below the WCAG 2.2
  24 px minimum (`Checkbox` in `client/src/components/ui/controls.jsx`, `Th` in `table.jsx`).
- **Trends, Export CSV without a token:** the browser downloads the URL directly, so a server error
  arrives as a downloaded JSON file instead of a message (`client/src/lib/trendsExport.js`).
- **A reopened OPC UA mapping** leaves the tag table's Unit and Description placeholders blank; the
  tag's details panel shows the server's values (`client/src/pages/tags/editor/TagTable.jsx`).
- **The Sparkplug primary-host control is on the Tags page**, not on the broker
  (`client/src/pages/tags/HostStatePanel.jsx`).
- **Sorting is partial:** the Historians, Recorder, Models and Contracts lists do not sort.
- **The mapping preview has no lint delta**; it shows collisions, raw-address and option warnings
  only (`previewBinding` in `server/services/bindingModel.js`).

## Accepted security limits

See [SECURITY.md](../SECURITY.md) for the deployment rules these sit in.

- **MQTT broker hosts, OPC UA endpoints and historian URLs are outside the egress guard**, by
  decision; only link-local and cloud-metadata targets are refused for them. An admin token can
  make the server connect to any other host it can reach through those three paths.
- **With an outbound proxy, the proxy resolves the name.** A connection that goes through
  `MANIFOLD_PROXY` is asked for by host name, so the address Manifold checked is not necessarily
  the one the proxy connects to, and a name Manifold cannot resolve is not checked at all. The
  proxy is trusted not to route such a name to a metadata or internal address
  ([SECURITY.md](../SECURITY.md)).
- **DNS re-resolution for some historians:** TimescaleDB and HTTPS historians without a custom CA
  are checked on the resolved address, but the library resolves the name again to connect, so an
  answer that changes in between is not caught (`server/services/historians.js`).
- **BACnet invoke ids are 8 bits** (the protocol's size). They start from a random value and a
  reply is accepted only from the device's address for a pending request, but a peer that can see
  the traffic and spoof the device's address can still answer first (`server/drivers/bacnet/client.js`).
- **MTConnect responses are held in memory** up to `maxResponseBytes` (default 8 MiB, at most
  256 MiB) and parsed into a tree of at most 2,000,000 elements; a hostile agent can make one
  driver process use that much (`server/drivers/mtconnect/xml.js`, `index.js`). Use **Run this
  device in its own driver process** for agents you do not trust.
- **The console keeps the API token in `localStorage`** (`tc.authToken`), readable by any script
  in the page origin; the client is served with a Content-Security-Policy. Sign out from
  **Settings → General → Session**.
- **`npm audit` reports advisories in `nodemon`**, a development dependency of `server/` used only
  by `npm run dev`; it is not in the production image.
