# Releasing Manifold

## Cutting a release

**Before the release**, merge these to `main`:

- the new `version` in `package.json`, `server/package.json`, `client/package.json` and
  `mcp/package.json`, and in the root entry of each `package-lock.json`;
- the version the MCP server reports, in `mcp/index.js`;
- the image tag in `service/docker/compose.yml` (the archive build refuses a mismatch);
- a CHANGELOG entry;
- release notes in `docs/releases/v<version>.md` with a `## Highlights` section (the site build
  fails without one).

**Then start the release** in one of two ways. Both run `.github/workflows/release.yml`.

- **From the browser:** GitHub → Actions → *Release* → *Run workflow* (branch `main`) →
  *Run workflow*. It releases the version in `package.json` as `v<version>` and creates the tag
  itself. It refuses to run if that tag already exists or if it is started from another branch.
  `v1.1.0` and `v1.2.0` were released this way.
- **With a tag,** from a checkout of `main`. This route has not been used yet.

  ```bash
  git pull origin main
  git tag -a v<version> -m "Manifold <version>"
  git push origin v<version>
  ```

  Creating the tag in GitHub → Releases → *Draft a new release* starts the same workflow.

The workflow:

1. Builds the root `Dockerfile` (client bundled into the server image) and
   pushes `ghcr.io/<owner>/manifold` tagged `<version>`, `<major>.<minor>`,
   and `latest` (linux/amd64).
2. Builds the release archives with `scripts/package-release.mjs` and checks them
   with `scripts/verify-release-bundle.mjs` (see [Release archives](#release-archives)).
3. Creates a GitHub Release for the tag with three files attached:
   `manifold-<version>.tar.gz`, `manifold-<version>.zip` and `SHA256SUMS`. The release text is
   `docs/releases/v<version>.md` when that file exists; otherwise it is a short pointer to
   [CHANGELOG.md](../CHANGELOG.md), the image and the downloads. GitHub's generated list of merged
   pull requests is appended either way.

The website needs no edit. A tag push or a published release starts `.github/workflows/pages.yml`,
which rebuilds the site from `main`. The version comes from `package.json`. The "What is new"
section on the landing page comes from the `## Highlights` section of the newest
`docs/releases/vX.Y.Z.md`, which also gets its own page. Merging the version bump and the release
notes to `main` already rebuilds the site, so it can show the new version a little before the tag
and the image exist.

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

The `.tar.gz` (Linux, macOS) and the `.zip` (Windows) have the same content. In both, the Windows
scripts have CRLF line endings and the shell scripts LF. The production dependency tree
(`server/package-lock.json` without dev dependencies: 292 packages) has no install scripts and no
native binaries, so one archive serves every OS and CPU. The build fails if a `.node` file or a
`binding.gyp` appears in it. At 1.1.0 the `.tar.gz` is about 9 MB and the `.zip` about 12 MB
(43 MB unpacked, 38 MB of it `server/node_modules`).

Build them locally as CI does (needs Node.js, npm, GNU tar and zip; network for `npm ci`):

```bash
node scripts/package-release.mjs --out dist/release          # builds the client, then the archives
node scripts/verify-release-bundle.mjs dist/release           # unpack, start, check, stop
```

`package-release.mjs` refuses to build when the four `package.json` versions or the image tag in
`service/docker/compose.yml` disagree. `verify-release-bundle.mjs` does the following:

1. Checks `SHA256SUMS`, unpacks both archives outside the checkout and compares them.
2. Starts the unpacked server with `bin/manifold` on a temporary data directory, with the app
   folder not writable (as `nobody` when run as root).
3. Checks `/health`, `/ready`, the UI and one asset.
4. Adds a Modbus device against a simulator and reads a value through the driver process.
5. Stops the server with SIGTERM and expects exit 0, the driver process gone and the lock removed.

CI runs both scripts on every pull request (the `release-bundle` job, no upload), so a broken
archive fails before a release.

### Checking a download

`SHA256SUMS` holds one line per archive. In the folder with the downloads:

| OS | Command |
|---|---|
| Linux | `sha256sum -c SHA256SUMS --ignore-missing` (prints `OK` per file) |
| macOS | `shasum -a 256 -c SHA256SUMS --ignore-missing` |
| Windows (PowerShell) | `(Get-FileHash .\manifold-<version>.zip -Algorithm SHA256).Hash` and compare with the line in `SHA256SUMS` (case does not matter) |

## Verification status

CI runs on every push and pull request. The `server` job runs the whole node:test suite, including
a real node-opcua server and an in-process MQTT broker. The `integration` job runs the server
against real EMQX, InfluxDB, TimescaleDB and Timebase (`timebase/historian:1.3.4`) containers
(`server/test/services-int.test.js`).

### Proven in CI against real services

- MQTT intake, QoS-1 fallback, wildcard resolution (real EMQX over TCP).
- MQTT 5 over WebSocket: `ws://…:8083/mqtt`, `protocolVersion 5`, user
  properties surviving the broker round-trip into the topic store.
- InfluxDB: line-protocol writes and the Trends read-back path
  (`queryTags` and `querySeries`, the functions the UI calls).
- TimescaleDB: batch inserts into a real hypertable and `time_bucket`
  read-back.
- Timebase: TVQ writes to `POST /api/datasets/{dataset}/data` (datasets
  auto-create) and `querySeries` read-back. The test also queries a window before the first
  write and expects it to be empty, which shows that the `start` and `end` query parameters are
  honoured.
- OPC UA against a real node-opcua server (`server/test/support/opcuaTestServer.js`):
  endpoint discovery, None, Sign and SignAndEncrypt (Basic256Sha256,
  Aes128_Sha256_RsaOaep) with anonymous and user name logins, the trust flow
  (untrusted certificate refused, trusted by thumbprint, then connected),
  server restarts, outages, session and subscription loss, and bindings with
  Bad on loss and Good on recovery. Trust-on-first-connect trusts exactly
  the certificate fetched from the endpoint; there is no global accept window
  a concurrent connect could use.
- Sparkplug publisher and host STATE lifecycle, including retained-will
  delivery on abrupt death (in-process broker).
- The UI: every route in both themes at desktop and phone width with axe
  checks (serious and critical findings fail), against the real backend.

### Not verified

Specific to releases:

- **The published image and archives on a real machine.** The release workflow ran end to end for
  `v1.1.0` and `v1.2.0`: the image was pushed to GHCR, the archives were built, verified and attached, and the
  downloaded archives match `SHA256SUMS`. Nobody has yet run the published image or installed from
  the published archives on a real machine.
- **Starting a release by pushing a tag** (see [Cutting a release](#cutting-a-release)).
- **The service installers on their target systems**: `service/windows/` on
  Windows, `service/macos/` on macOS, `service/linux/install.sh` under a real
  systemd, and `service/docker/compose.yml` with a Docker daemon.

Everything else that is unverified (device drivers and IoT conventions on real hardware,
third-party OPC UA servers, Timebase details, the outbound proxy, WebGL on real GPUs and more) is
listed in [Known issues](KNOWN-ISSUES.md#not-verified).
