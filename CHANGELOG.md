# Changelog

All notable changes to Manifold are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Exporting is admin only.** Every `/api/exports` route, the list included, now answers `403` to a viewer
  token, and the Export buttons are disabled in a viewer session. In 1.3.0 a viewer could list, preview and
  download exports, including captured sample values.

## [1.3.0] - 2026-12-26

Release notes: [docs/releases/v1.3.0.md](docs/releases/v1.3.0.md).

### Added

- **Exports.** A mapping, pipeline route or model can be exported as a ZIP for building the same thing in another
  system: a spec pack (topic tree, tag list CSV, JSON Schemas, an AsyncAPI 3.0 document and a written specification),
  a Manifold bundle that another Manifold imports, and rule configs for the EMQX rule engine and HiveMQ Data Hub.
  Every export can include test vectors: sample inputs captured from the live topics and the exact outputs Manifold
  produces for them, computed by the engines that run in Manifold. Samples hold real plant values and can be left
  out. The archive holds no credentials. Open it from **Export** on the Pipelines and Tags pages, from
  `/api/exports`, or preview it with the MCP tools `exports_list` and `export_preview`. See
  [Exporting](docs/wiki/Exporting.md).
- **Bundle import.** **Import bundle** maps every connection a bundle needs to a connection of this instance,
  stores nothing unless the whole bundle is valid, and stores every imported item switched off.
- Each broker rule config comes with a coverage report: per item and step, what was translated and what was not.
  Models, mappings and routes into a historian get no broker rule. The EMQX rules are checked in CI against a real
  EMQX 5.8; the HiveMQ output has not been run against a real broker and says so in the export.

### Maintenance

- Removed the `native/` benchmark crate, which nothing built or loaded; its results stay in ARCHITECTURE.md.

## [1.2.0] - 2026-12-26

### Added

- **Outbound proxy.** Set `MANIFOLD_PROXY` (`http://[user:password@]host:port`, or `https://`) and cloud MQTT
  brokers (all four transports), historians, alert webhooks and HTTP/JSON, MTConnect, Matter and Z-Wave JS devices
  connect through the corporate HTTP proxy. `MANIFOLD_NO_PROXY` lists exceptions and `MANIFOLD_PROXY_CA` a private
  CA for an `https://` proxy. LAN and localhost targets, OPC UA, fieldbus and UDP drivers stay direct. Health shows
  the proxy and what uses it, and errors say whether the proxy or the target failed. See
  [Operations: Behind a proxy](docs/wiki/Operations.md#behind-a-proxy).

### Fixed

- An InfluxDB or Timebase historian over HTTPS with *Verify TLS certificate* off or a custom CA failed every
  request with `fetch failed`. This defect is in 1.1.0; update if you use such a historian.

### Maintenance

- Updated: helmet 8, mqtt 5.18.1, node-opcua 2.198.1, undici 8.14.1, socket.io 4.8.4, Vite 8.4.4, three 0.188,
  Playwright 1.66.1, mermaid 13 (website diagrams) and other minor and patch versions; three GitHub Actions. Held
  back: lucide-react (newer versions break the graph's icon import), ESLint 10 in the client (its React plugin
  does not support it yet) and Express 5.
- Removed unused code and two unused client packages (date-fns, framer-motion). A malformed Sparkplug payload no
  longer prints a stack trace to the log; the error is still recorded on the message.
- Documentation: a copy pass over every page, with corrections where a page disagreed with the code.

## [1.1.0] - 2026-12-05

The first public release. Everything in Manifold is new in this version, so this entry describes what it
contains. The release notes are in
[docs/releases/v1.1.0.md](docs/releases/v1.1.0.md).

### Highlights

- **One browsable namespace for plant data**: MQTT (3.1.1 and 5) and Sparkplug B topics, OPC UA nodes and device
  tags, shown live as a tree, a graph and tables.
- **Read-only device drivers**: Modbus TCP, Siemens S7, EtherNet/IP (Logix), BACnet/IP, SNMP, HTTP/JSON, MTConnect,
  CoAP, and Matter and Z-Wave through their bridge servers. Every driver except Modbus TCP is experimental. Devices
  have a table with profiles, bulk creation, probe, import from the controller, and polling health.
- **IoT devices over MQTT**: Zigbee2MQTT, Z-Wave JS UI, Home Assistant discovery, Tasmota, Shelly, ChirpStack and
  The Things Stack traffic becomes devices with named tags. Manifold never publishes to them.
- **Mapping to a Unified Namespace**: tags by list or by rule, per-tag units, scale, states, limits and context,
  quality, `_status` and `_meta` topics, Sparkplug B output, and a direct historian target.
- **Pipelines and historians**: routes with transforms; InfluxDB, TimescaleDB and Timebase targets with an
  on-disk outbox; Trends with CSV export.
- **Alerts**: rules with severities, active alarms, acknowledgement with notes, a history that survives restarts,
  and webhook notifications.
- **Broker tools**: a read-only security posture, an opt-in round-trip canary and public test-broker presets.
- **Payload codecs**: JSON, CBOR, MessagePack, SenML, Protobuf and Avro.
- **OPC UA client**: browse, subscribe, and Sign and SignAndEncrypt security.
- **An MCP server** with 83 tools, so an AI assistant can explore and configure Manifold.
- **Interface**: light, dark and system themes; every page is checked automatically for accessibility.

### Install and run

- Ready-to-run downloads, `manifold-1.1.0.tar.gz` (Linux, macOS) and `manifold-1.1.0.zip` (Windows), that need
  only Node.js 20.19 or newer, with `SHA256SUMS`; and a Docker image, `ghcr.io/zbest1000/manifold`.
- Runs as a service: a Linux installer (systemd), Docker Compose, a Windows installer and a macOS installer. It
  starts at boot and restarts after a failure.
- Crash resistance: a clean stop within a time limit, settings on disk before a change is confirmed, a damaged
  settings file restored from a backup, one instance per data directory, a memory cap per driver process.
- An [install guide](docs/wiki/Install-Guide.md) for first-time users, with drawings.

### Security

- An access token is required to listen on anything but this machine; without one the server answers only local
  host names and origins.
- Passwords, tokens, community strings, private keys and webhook URLs are never returned by the API, and must be
  entered again when a connection's address changes.
- Devices on private or loopback addresses are refused until a setting allows them; link-local and cloud-metadata
  addresses are always refused. Every device driver can only read.
- Details: [SECURITY.md](SECURITY.md).

### Known issues

- **No driver and no IoT convention was verified on real hardware.** They were checked against simulators written
  with them. The procedure for engineers with real devices is
  [Verifying on real hardware](docs/wiki/Verifying-on-Real-Hardware.md).
- **OPC UA was verified only against node-opcua's server**, not against Kepware, Siemens, Ignition or Prosys.
- **The Windows and macOS installers have not been run on real machines**, and the Linux installer only in its
  `--dry-run` mode.
- **Historian points still in memory are lost on a hard kill or power cut** (up to about two seconds). A normal
  stop loses none.
- **CoAP over DTLS (`coaps://`) is not supported**, and the HTTP drivers do not implement digest authentication.
- **The host names and ports of the public test-broker presets were not checked** against the operators'
  documentation.
- **Some details of the Timebase historian target are unconfirmed** (ordering of old samples, Bad samples without a
  value, quality codes).
- The full list is in [Known issues](docs/KNOWN-ISSUES.md).

[Unreleased]: https://github.com/zbest1000/manifold/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/zbest1000/manifold/releases/tag/v1.3.0
[1.2.0]: https://github.com/zbest1000/manifold/releases/tag/v1.2.0
[1.1.0]: https://github.com/zbest1000/manifold/releases/tag/v1.1.0
