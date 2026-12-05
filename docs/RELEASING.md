# Releasing Manifold

## Cutting a release

Releases are driven entirely by git tags. From a checkout of `main`:

```bash
git pull origin main
git tag -a v1.1.0 -m "Manifold 1.1.0"
git push origin v1.1.0
```

(Equivalently: GitHub → Releases → *Draft a new release* → create tag `v1.1.0`
on `main` → publish. Tags created through the Releases UI fire the same
workflow.)

**Without git, from the browser:** GitHub → Actions → *Release* → *Run workflow* (branch `main`) →
*Run workflow*. It releases the version in `package.json` as `v<version>`, creates the tag itself, and
refuses to run if that tag already exists or if it is started from another branch.

Either way, the run of `.github/workflows/release.yml`, which:

1. Builds the root `Dockerfile` (client bundled into the server image) and
   pushes `ghcr.io/<owner>/manifold` tagged `<version>`, `<major>.<minor>`,
   and `latest` (linux/amd64).
2. Builds the release archives with `scripts/package-release.mjs`, checks them
   with `scripts/verify-release-bundle.mjs` (below), and creates a GitHub
   Release for the tag with generated notes, a link to
   [CHANGELOG.md](../CHANGELOG.md) and three files attached:
   `manifold-<version>.tar.gz`, `manifold-<version>.zip` and `SHA256SUMS`.

## Release archives

For people without Docker. Each archive holds one folder, `manifold-<version>/`, that needs only
Node.js 20.19 or newer on the target machine:

```text
manifold-<version>/
  server/                 the server, with its production node_modules (no native addons)
  client/dist/            the built web UI
  bin/manifold            launcher for Linux and macOS (bin/manifold.cmd for Windows)
  service/linux/          manifold.service, install.sh
  service/docker/         compose.yml, .env.example
  service/windows/        install.ps1, uninstall.ps1, run-manifold.ps1
  service/macos/          com.manifold.server.plist, install.sh
  manifold.env.example    every common setting, token empty
  INSTALL.txt             the shortest instructions per platform
  LICENSE  CHANGELOG.md  VERSION
```

The `.tar.gz` (Linux, macOS) and the `.zip` (Windows) have the same content; in both, the Windows
scripts have CRLF line endings and the shell scripts LF. The production dependency tree
(`server/package-lock.json` without dev dependencies: 294 packages) has no install scripts and no
native binaries, so one archive serves every OS and CPU; the build fails if a `.node` file or a
`binding.gyp` ever appears in it. At 1.1.0 the `.tar.gz` is about 9 MB and the `.zip` about 12 MB
(43 MB unpacked, 38 MB of it `server/node_modules`).

Build them locally exactly as CI does (needs Node.js, npm, GNU tar and zip; network for `npm ci`):

```bash
node scripts/package-release.mjs --out dist/release          # builds the client, then the archives
node scripts/verify-release-bundle.mjs dist/release           # unpack, start, check, stop
```

`package-release.mjs` refuses to build when the four `package.json` versions or the image tag in
`service/docker/compose.yml` disagree, so bump that tag with the version. `verify-release-bundle.mjs`
checks `SHA256SUMS`, unpacks both archives outside the checkout, compares them, then starts the
unpacked server with `bin/manifold` on a temp data directory with the app folder not writable
(as `nobody` when run as root), checks `/health`, `/ready`, the UI and one asset, adds a Modbus
device against a simulator and reads a value through the driver process, and stops it with
SIGTERM (exit 0, driver process gone, lock removed). CI runs both on every pull request (the
`release-bundle` job, no upload), so a broken archive fails before a tag.

### Checking a download

`SHA256SUMS` holds one line per archive. In the folder with the downloads:

| OS | Command |
|---|---|
| Linux | `sha256sum -c SHA256SUMS --ignore-missing` (prints `OK` per file) |
| macOS | `shasum -a 256 -c SHA256SUMS --ignore-missing` |
| Windows (PowerShell) | `(Get-FileHash .\manifold-<version>.zip -Algorithm SHA256).Hash` and compare with the line in `SHA256SUMS` (case does not matter) |

The website updates itself: the tag push starts `.github/workflows/pages.yml`, which rebuilds the site from
`main`, so the version (from `package.json`), the "What is new" section on the landing page (from the newest
`docs/releases/vX.Y.Z.md`, its `## Highlights` section) and a page for the release notes appear without editing
the site. Keep a `## Highlights` section in each release notes file; the site build fails without one. Merging the
version bump and the release notes to `main` already rebuilds the site, so it may show the new version a little
before the tag and the image exist.

Release notes: if `docs/releases/<tag>.md` exists (for example `docs/releases/v1.1.0.md`), the
workflow uses it as the release text; otherwise the release points at the changelog.

Before tagging: bump the `version` field in `package.json`,
`server/package.json`, `client/package.json`, and `mcp/package.json`, the image
tag in `service/docker/compose.yml` (the archive build checks it), add a
CHANGELOG entry, and merge that to `main` first. (For v1.1.0 this is done:
every `package.json` and the root entries of each `package-lock.json`, the MCP
server's reported version in `mcp/index.js`, and the `[1.1.0]` CHANGELOG section.)
The release body points to the CHANGELOG; paste the release notes into the
GitHub release by hand if you want more than the generated list.

## Verification status

What is proven versus assumed, as of v1.1.0. CI runs on every push and pull
request: the `server` job runs the whole node:test suite (including a real
node-opcua server and an in-process MQTT broker), and the `integration` job runs
the server against **real** EMQX, InfluxDB, TimescaleDB and Timebase
(`timebase/historian:1.3.4`) containers (`server/test/services-int.test.js`).

### Proven in CI against real services

- MQTT intake, QoS-1 fallback, wildcard resolution (real EMQX over TCP).
- MQTT 5 over WebSocket: `ws://…:8083/mqtt`, `protocolVersion 5`, user
  properties surviving the broker round-trip into the topic store.
- InfluxDB: line-protocol writes **and** the Trends read-back path
  (`queryTags` + `querySeries`, the functions the UI calls).
- TimescaleDB: batch inserts into a real hypertable and `time_bucket`
  read-back.
- Timebase: TVQ writes to `POST /api/datasets/{dataset}/data` (datasets
  auto-create) and `querySeries` read-back, including a window-before-writes
  emptiness check, so the `start`/`end` query parameters are proven honored.
- **OPC UA against a real node-opcua server** (`server/test/support/opcuaTestServer.js`):
  endpoint discovery, None, **Sign and SignAndEncrypt** (Basic256Sha256,
  Aes128_Sha256_RsaOaep) with anonymous and user name logins, the trust flow
  (untrusted certificate refused, trusted by thumbprint, then connected),
  server restarts, outages, session and subscription loss, and bindings with
  Bad on loss and Good on recovery. Trust-on-first-connect now trusts exactly
  the certificate fetched from the endpoint; there is no global accept window
  a concurrent connect could use.
- Sparkplug publisher and host STATE lifecycle, including retained-will
  delivery on abrupt death (in-process broker).
- The UI: every route in both themes at desktop and phone width with axe
  checks (serious and critical findings fail), against the real backend.

### Still assumed — verify when you have the environment

- **The release pipeline itself.** `release.yml` and the root `Dockerfile` have
  never executed end-to-end (the development environment had no Docker daemon
  and no tag-push permission). The first `v1.1.0` tag is the real test. Since
  1.0.0 the workflow's actions were upgraded and every action is pinned to a
  commit SHA, which has not been exercised on a tag either. If the image build
  fails, start with the `npm ci` steps and the `/app/server` +
  `/app/client/dist` layout. After the image is pushed, run it with a token
  (`-e MANIFOLD_AUTH_TOKEN=...`): without one the server binds loopback inside
  the container and the published port reaches nothing. The image now installs
  `tini` with `apt-get` and checks health on `/ready`; neither has been built.
  The release archives were built and verified locally with the same two
  scripts the workflow runs; attaching them to a release has not run.
- **The service installers on their target systems**: `service/windows/` on
  Windows, `service/macos/` on macOS, `service/linux/install.sh` under a real
  systemd, and `service/docker/compose.yml` with a Docker daemon
  ([KNOWN-ISSUES](KNOWN-ISSUES.md)).
- **Device drivers and IoT conventions on real hardware.** None has been run
  against a real device; every driver except Modbus TCP is experimental. See
  [Verifying on real hardware](wiki/Verifying-on-Real-Hardware.md).
- **Third-party OPC UA servers** (Kepware, Siemens S7-1500, Ignition, Prosys)
  and tens of thousands of monitored items.
- **Timebase REST details**: ordering of old samples, the shape of a Bad sample
  without a value, the 500 ms resolution, quality codes and batch limits; and
  authentication: the CI container runs unauthenticated, and the `apiKey` →
  `Authorization: Bearer` mapping has not been exercised against a secured
  instance. CI uses 1.3.4; 2.x is current.
- **Public test-broker presets**: host names and ports written from memory.
- **WebSocket path defaults.** `wsPath` defaults to `/mqtt` (EMQX/HiveMQ
  convention). Mosquitto's websocket listener uses no path — set `wsPath`
  accordingly per broker.
- **Shared subscriptions under load.** `$share/<group>/<filter>` intake is
  proven to subscribe correctly; load-balancing across multiple Manifold
  instances hasn't been observed.
- **WebGL and 3D on real GPUs**: only a software renderer was used.
