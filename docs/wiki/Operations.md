# Operations

> **Goal:** run Manifold authenticated, audited and monitored, with its
> configuration in git.

## At a glance

The **Overview** page shows platform health live. From top to bottom:

- **Needs attention**: what is wrong, worst first, each row linking to where it is fixed.
  It lists connections that are down, routes and historians with rejected points or a
  pending backlog that keeps growing, alert rules firing or breached, enabled mappings
  that are not publishing (with the first reason), and stored objects with a broken
  reference (from `GET /api/system/broken-references`). When nothing is wrong it is a
  single line.
- **Sources**: MQTT brokers, Devices, OPC UA servers, Topics, Ingest.
- **Data flow**: pipeline routes and what they delivered, historian points and what is
  queued, tag values published and how many the deadband held back, alert events and
  rules configured.
- **Connections**: every broker, device and OPC UA connection with its state, problems
  first.
- **Latest values**.

![Overview in the dark theme](images/overview.png)

![The Health page](images/health.png)

The **Health** page shows Manifold's own Prometheus `/metrics` in the
browser: process uptime, memory and event-loop delay; per-broker message rate
and topic counts; and every engine counter (pipelines, outbox, contracts,
alerts, bindings, recorder). Each has a rolling sparkline, and a value past its
threshold (event-loop delay, dropped or spilled points, errors) is marked amber.

## Authentication and roles

Manifold can publish to brokers, actuate equipment through Sparkplug
commands, and scan networks. Run it authenticated anywhere beyond localhost:

```bash
MANIFOLD_AUTH_TOKEN=$(openssl rand -hex 24) \
MANIFOLD_VIEWER_TOKEN=$(openssl rand -hex 24) \
npm start
```

| Role | Token | Can |
|---|---|---|
| Admin | `MANIFOLD_AUTH_TOKEN` | everything: API, socket, mutations |
| Viewer | `MANIFOLD_VIEWER_TOKEN` | read everything; mutations refused with 403, **except** a short allowlist of read-only POSTs (below) |

**Behaviour to be aware of:**

- A viewer token **by itself turns authentication on**, exactly like an admin
  token. If you set only `MANIFOLD_VIEWER_TOKEN` there is no admin: set
  `MANIFOLD_AUTH_TOKEN` (or an admin entry in `MANIFOLD_TOKENS`) too.
- Roles fail closed. In `MANIFOLD_TOKENS` an **unknown role is rejected** with
  a startup error and that entry is ignored.
  If tokens are configured but every entry is rejected, auth **stays on** and
  everything answers 401, never an open server. A token that itself contains
  `:` needs an explicit role as the last segment (`bot:ab:cd:viewer`).
- Viewers may call these POSTs because they cannot change anything: historian
  trend queries, pipeline dry-runs, subscription resolve, schema inference,
  device tag validation, mapping previews and name suggestions, i3X reads and
  CESMII history. The exact list is `VIEWER_READ_ONLY_POSTS` in
  `server/services/authConfig.js` (also quoted in
  [ARCHITECTURE.md](https://github.com/zbest1000/manifold/blob/main/ARCHITECTURE.md#security-model)).
  Everything else non-GET is refused, over HTTP and over the socket.
- Nobody sees alert **webhook URLs** back (Slack/Teams URLs are credentials): every role
  sees only that one is set and the service it calls (its origin). Saving a rule without
  `webhookUrl` keeps the stored one; the editor offers **Replace** and **Remove**.

Auth is enforced identically on the REST API **and** the Socket.IO handshake,
because the socket can publish and actuate. See
[the viewer experience](#the-viewer-experience-and-switching-sessions) below. `/health` stays open for
probes. `/metrics` requires a bearer token (any role) whenever a token is
configured; set `MANIFOLD_METRICS_PUBLIC=1` to leave it open for an
unauthenticated scraper. Failed logins, viewer 403s and throttled requests are
audited, never with the token (see [Audit log](#audit-log)).

### The viewer experience and switching sessions

![Settings, General: session, theme, topic graph style and the MCP server snippet](images/settings.png)

A browser with a viewer token sees the whole console, but every control that would change
something is **disabled and says why** ("Read-only session: changes are rejected" in a
tooltip or beside the control), pages that own mutations show a short read-only note, and
the sidebar shows a read-only marker. Editors still open (the mapping editor, device
form) so a viewer can look at configuration, with saving disabled. Webhook URLs and the
audit trail are hidden.

**Settings → General → Session** shows who this browser is signed in as (*Administrator*,
*Viewer (read-only)*, or *Open access (no token required)*) and whether a token is stored
in this browser. **Sign out / use a different token** clears the stored token and reloads, which
brings back the **Manifold is locked** screen where the next token is entered. That is how a
viewer switches to an admin token, and how a rotated token is replaced. A `401` while a token is
stored also returns to the unlock screen. If the server asks for no token the card says there is
nothing to sign out of.

### Fail closed by default

With **no token set**, the server binds `127.0.0.1` only and warns at startup.
An instance left without a token by accident is therefore reachable from its
own host and not from the network. Exposing an open instance to the network
takes an explicit setting:

```bash
MANIFOLD_HOST=0.0.0.0 npm start   # UNAUTHENTICATED and on the network
```

The Docker demo does this: it binds `0.0.0.0` inside the container but maps only
to host loopback (`127.0.0.1:5000:5000`), so `docker compose up` is reachable at
`localhost` and nowhere else. Because it is not bound to loopback, the `Host` check
below does not apply to it; set a token if it runs for long.

An open instance on loopback also checks the `Host` header: it answers only to
`localhost`, `127.x` and `::1`, and refuses any other name with 421. A web page on
another site whose name was re-pointed at `127.0.0.1` (DNS rebinding) therefore cannot
drive it, and the Socket.IO connection refuses foreign `Origin`s. If you reach a
token-less local instance by another name (an `/etc/hosts` alias), list it in
`MANIFOLD_ALLOWED_HOSTS` (comma-separated). With a token, or a non-loopback bind,
the token is the protection and any `Host` is accepted.

### Named tokens

For teams, `MANIFOLD_TOKENS` issues **individually revocable** tokens with a
name and a role. The name is what appears in the audit trail:

```bash
MANIFOLD_TOKENS="alice:$(openssl rand -hex 24):admin,dashboard:$(openssl rand -hex 24):viewer" npm start
```

Format: `name:token:role,...` with role `admin` or `viewer`. To revoke one
person's access, remove that entry; no shared secret has to be rotated.

### Brute-force protection and rate limiting

Failed authentication is rate-limited per IP, on **both** the REST API and the
socket handshake. After **20 failures in a minute**, further attempts get `429`
until the window passes. Successful requests are unaffected. A separate general
limiter caps overall `/api` traffic (default 600 requests/minute per IP;
`MANIFOLD_RATE_MAX` / `MANIFOLD_RATE_WINDOW_MS`), and `helmet` sets standard
security headers on every response.

**Behind a reverse proxy** every request arrives from the proxy's address, so without
more configuration all users share one rate-limit bucket and one auth-failure counter,
and the audit log records the proxy. Set `MANIFOLD_TRUST_PROXY` to the number of proxy
hops in front of Manifold (`1` for one nginx/Traefik/IIS) or to the proxy addresses or
subnets (`10.0.0.5,10.0.1.0/24`, `loopback`); the client address is then taken from
`X-Forwarded-For`. It is off by default. `true` is refused with a startup warning: it
would trust any `X-Forwarded-For`, so every client could choose its own address and step
around the limits. Do not set it when Manifold is reached directly.

### Network safety (egress guard)

Features that reach out to other machines pass their targets through one egress
guard. Loopback, link-local (including the cloud-metadata address
`169.254.169.254`), multicast, and reserved ranges are **always** blocked, so
Manifold cannot be used as an SSRF pivot or an internal port scanner. IPv6
forms that embed an IPv4 address (mapped, NAT64, 6to4) are judged by the
embedded address.

RFC1918 / LAN targets are **fail-closed by default**, although they are the
normal case on a plant network and what Discovery exists to scan. Set
`MANIFOLD_ALLOW_PRIVATE_TARGETS=1` on a trusted on-prem network to allow them
(the server warns at startup when it is on). The Docker demo sets it, because
it is reachable only from its own host.

What the guard covers:

| Path | Enforcement |
|---|---|
| Network scanner (Discovery) | each candidate address is checked |
| i3X, CESMII, broker admin API, **alert webhooks** | checked before the request, at connect time and on every redirect |
| **Device drivers** (every protocol, TCP, UDP, HTTP and WebSocket) | checked when a device is saved, tested or started, and again while it runs |

**i3X, CESMII, broker admin API and alert webhooks.** The target is checked before
the request, and the connect-time address is pinned, which closes DNS rebinding.
Redirects are followed manually (at most 5), every hop is re-checked, and
credentials are dropped on a cross-origin redirect. A webhook to `localhost` or a
private address is **refused** (private ones work with
`MANIFOLD_ALLOW_PRIVATE_TARGETS=1`).

**Device drivers.** A hostname is resolved and validated in the server process.
The validated address is passed to the driver host, which connects to **that
address** (the hostname stays for display), so there is no re-resolution window.
The name is re-resolved whenever a driver host restarts and every 30 s for running
devices. If it now resolves to a blocked address, the device goes offline with
that reason instead of connecting. **Loopback is allowed only with
`MANIFOLD_ALLOW_LOOPBACK_DEVICES=1`** (for simulators; the server warns at startup
when set). Metadata ranges stay blocked either way. A refused device shows as
Stopped with the reason.

**Not covered:** MQTT broker hosts, OPC UA endpoints, and historian / database
URLs are **not** checked against private or loopback ranges, because a broker or
historian on `localhost` or the LAN is the normal setup. An admin configures these
connections by hand and can point them at any host the server can reach, with one
exception: they **do** refuse **link-local and cloud-metadata** targets. These are
169.254.0.0/16 (including `169.254.169.254`), fe80::/10, the metadata helper
addresses of Azure, Alibaba, Oracle and AWS (IPv6), and metadata host names such as
`metadata.google.internal`. A save is answered 403. A connection whose name later
resolves to such an address fails to connect with *link-local or cloud-metadata
address* as its last error (MQTT on every reconnect, OPC UA before every session,
historians before every request). Treat admin tokens accordingly, and use network
policy for these three paths.

The public test-broker presets in the connect form only fill the form. They are
public host names, so they pass the guard, and a preset added twice is refused by
the usual duplicate-broker rule.

### Behind a proxy

On a network where the only way out is an HTTP proxy, a broker or historian in the cloud shows
*cannot connect* (a timeout, or a name that does not resolve) until Manifold is told about the proxy.
Three settings, read once at start (a change needs a restart):

| Setting | Meaning |
|---|---|
| `MANIFOLD_PROXY` | The proxy: `http://host:port`, `http://user:password@host:port`, or `https://...` when the proxy itself is reached over TLS. The port defaults to 80 / 443. A character in the user name or password that has a meaning in a URL (`@ : / # ? %`) is written percent-encoded (`@` is `%40`). Empty or unset: no proxy, everything connects directly |
| `MANIFOLD_NO_PROXY` | Comma-separated targets that connect directly even though they are public: a host name (covers its subdomains too), `.example.com` or `*.example.com` (subdomains), an IP address, or an IPv4 range such as `10.20.0.0/16` |
| `MANIFOLD_PROXY_CA` | Path of a PEM file with the certificate authority that signed an `https://` proxy's certificate, when it is a private one. The file is read at start |

Manifold opens a tunnel through the proxy with HTTP `CONNECT` and then speaks the usual protocol
(MQTT, TLS, HTTP, PostgreSQL) inside it, so TLS certificates are still checked against the broker or
historian, not the proxy. Authentication is **Basic** (user name and password). SOCKS proxies,
NTLM/Kerberos (Negotiate) authentication and proxy auto-configuration (PAC) files are not supported.

`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` are **not read**. They are often set machine-wide for
other programs, and reading them would change where an existing installation's connections go
without anyone asking for it. When one of them is set and `MANIFOLD_PROXY` is not, the log says so at start.

**What goes where.** A proxy changes the route of connections to *public* addresses only:

| Connection | With `MANIFOLD_PROXY` set |
|---|---|
| MQTT brokers (`mqtt`, `mqtts`, `ws`, `wss`) | through the proxy |
| Historians: InfluxDB and Timebase (HTTP/HTTPS), TimescaleDB/PostgreSQL | through the proxy |
| Alert webhooks; i3X, CESMII and broker admin API requests | through the proxy (every redirect hop is routed and checked again) |
| URL devices: HTTP/JSON, MTConnect, Matter server, Z-Wave JS | through the proxy |
| OPC UA | **always direct.** The OPC UA client library opens its own socket and cannot be given a tunnel. An OPC UA server that is only reachable through the proxy does not connect; the connection shows a note saying so |
| Modbus TCP, S7, EtherNet/IP | always direct (fieldbus devices are on the plant network) |
| SNMP, BACnet/IP, CoAP | always direct (UDP cannot go through an HTTP proxy) |
| Discovery scans | always direct |
| Loopback and private (LAN) addresses, `localhost`, and everything on the no-proxy list | always direct, with exactly the checks described above |

How a target is sorted: an IP address by its range; a host name is resolved on the Manifold machine
first. A name that resolves to public addresses only goes through the proxy (the proxy is given the
*name*, and resolves it again itself). A name with a private or loopback address connects directly,
as without a proxy. A name the machine cannot resolve is handed to the proxy, because on such
networks only the proxy can resolve public names. Link-local and cloud-metadata targets, by address
or by name, are refused before the proxy is contacted, as they are without one.

**Where to see it.** The start-up log has a `[proxy]` line with the proxy (password shown as
`***`) and the no-proxy list. **Health** shows an *Outbound proxy* section with what goes through it
and what stays direct, and `GET /api/system/status` has the same under `outboundProxy`. A broker
that is tunnelled shows *Route: via proxy host:port* in its security posture. The password is never
shown, logged or exported.

**When it fails**, the error names the hop:

| Error on the connection | Meaning |
|---|---|
| `proxy host:port is unreachable (...); no tunnel to target:port` | The proxy itself cannot be reached: wrong address or port, or a firewall |
| `proxy host:port did not open the tunnel to target:port within 15000 ms` | The proxy accepted the connection and then said nothing |
| `proxy host:port: the TLS connection to the proxy itself failed (...)` | An `https://` proxy whose certificate is not trusted: set `MANIFOLD_PROXY_CA` |
| `proxy host:port did not answer the tunnel request ... with HTTP` | Something other than an HTTP proxy listens there (a SOCKS proxy, for example) |
| `proxy host:port refused the tunnel to target:port: 407 ...` | The proxy wants a user name and password, or rejects the ones in `MANIFOLD_PROXY` |
| `proxy host:port refused the tunnel to target:port: 403 ...` | The proxy's policy does not allow that host or port. Many proxies allow `CONNECT` to port 443 only: use `wss` or `mqtts` on 443 if the broker offers it, or ask for the port to be allowed |
| `proxy host:port refused the tunnel to target:port: 502 ...` (also 503, 504) | The proxy could not resolve or reach the target |
| `proxy host:port closed the connection before the tunnel ... was open`, or `the connection to target:port through proxy host:port was closed ...` | The proxy dropped the connection, before or after the tunnel was open |
| `... (through proxy host:port)` after another error | The tunnel was open; the broker or historian itself failed (TLS, credentials, protocol) |

A malformed setting stops the start with one `[manifold] FATAL:` line and exit code 9; the value is
not printed, because it may contain the password.

**Examples.**

Linux service (`/etc/manifold/manifold.env`, then `sudo systemctl restart manifold`), and the same
lines in `manifold.env` next to `bin/` for a manual start:

```
MANIFOLD_PROXY=http://plant:s3cret@proxy.corp.example:3128
MANIFOLD_NO_PROXY=historian.corp.example,.plant.example,10.20.0.0/16
```

Docker (`service/docker/.env`, then `docker compose up -d`): the same two lines; compose passes
everything in `.env` to the container. For `MANIFOLD_PROXY_CA`, mount the file and give the path
inside the container:

```yaml
    volumes:
      - ./proxy-ca.pem:/etc/manifold/proxy-ca.pem:ro
```
```
MANIFOLD_PROXY=https://proxy.corp.example:3129
MANIFOLD_PROXY_CA=/etc/manifold/proxy-ca.pem
```

Windows (`C:\ProgramData\Manifold\manifold.env`, then restart the scheduled task or service): the
same lines as on Linux. A path for `MANIFOLD_PROXY_CA` is written as it is, for example
`MANIFOLD_PROXY_CA=C:\ProgramData\Manifold\proxy-ca.pem`.

The proxy sees which host and port each tunnel goes to, and sees the content of unencrypted
protocols (`mqtt`, `ws`, `http`); use the TLS variants. See [SECURITY](https://github.com/zbest1000/manifold/blob/main/SECURITY.md)
for what the proxy is trusted with.

### Stored secrets and address changes

Passwords, tokens and community strings are never sent back to the browser, so an editor
keeps the stored one when its field is left blank. That only holds while the address stays
the same: when the scheme, host or port changes (for a URL, its origin) and the secret is
left blank, the save is refused with 400 `{ code: "secret-required", field }` and the form
shows *The address changed, so the password must be entered again* next to the field.
Otherwise anyone with an admin token could move a connection to a server of their own and
receive the stored password. It applies to brokers, the broker admin API URL, historians,
OPC UA connections, devices (and the device connection test), and to config import: an
imported historian or device whose endpoint differs from the stored one is imported without
the stored secret. Renaming, or changing only a path, keeps the secret.

### CORS

The API only accepts browser requests from `CLIENT_URL` (default
`http://localhost:3000`). Set it to the origin your users load the
UI from when the client is served separately.

## Audit log

Every mutating API call and socket command is recorded (role, IP, route,
outcome) with secrets redacted. **Rejected requests are recorded too**: failed
authentication (401), viewer-forbidden (403) and throttled (429) requests are
audited even when they are GETs, because an investigation needs them. Bearer tokens are never written (only the matched token's *name*), and
query strings are dropped from the logged path. View under **Settings → Audit trail**
(admin only), or read the append-only JSONL in `MANIFOLD_DATA_DIR`.

`audit.jsonl` rotates by size: at `MANIFOLD_AUDIT_MAX_BYTES` (default 10 MiB)
it becomes `audit.jsonl.1`, then `.2` and so on up to `MANIFOLD_AUDIT_KEEP`
(default 5) files; the oldest is dropped.

## Prometheus

`GET /metrics` exposes event-loop delay percentiles, per-broker ingest,
per-route pipeline counters, outbox depth/spill/drops, contract violations,
binding counters and device and driver-host health:

```yaml
scrape_configs:
  - job_name: manifold
    authorization:            # needed when MANIFOLD_AUTH_TOKEN / MANIFOLD_TOKENS is set
      credentials: <viewer-token>   # a viewer-role token is enough
    static_configs:
      - targets: ['manifold-host:5000']
```

With auth enabled `/metrics` returns 401 without a token; set
`MANIFOLD_METRICS_PUBLIC=1` to scrape anonymously.

**Every series `/metrics` exposes** (from `server/services/metricsExporter.js`):

| Metric | Meaning |
|---|---|
| `manifold_process_uptime_seconds`, `manifold_process_memory_bytes`, `manifold_event_loop_delay_ms` | process health (event-loop delay as percentiles) |
| `manifold_event_loop_lag_seconds` (`stat` max/mean), `manifold_event_loop_slow_windows_total` | event-loop lag over the last 5 s and the count of windows past the warning threshold (see [Event-loop lag](#event-loop-lag)) |
| `manifold_process_cpu_seconds_total` (`mode` user/system) | process CPU time; `rate()` gives utilisation, 1.0 = one core |
| `manifold_host_load_average` (`period` 1m/5m/15m), `manifold_host_cpus`, `manifold_host_memory_bytes` (`kind` total/free) | the host or container the server runs on |
| `manifold_broker_messages_received_total`, `manifold_broker_topics` | per-broker ingest |
| `manifold_broker_canary_state` (`state` ok/slow/failing/not-permitted/pending/unknown, 1 for the current one), `manifold_broker_canary_success_ratio`, `manifold_broker_canary_latency_ms` (`quantile` 0.5/0.95), `manifold_broker_canary_last_success_age_seconds`, `manifold_broker_canary_probes_total` | the opt-in [broker canary](Broker-Setup#broker-canary-opt-in-round-trip-probe); only brokers that turned it on appear |
| `manifold_broker_posture_findings` (`severity` high/medium/low/info) | security findings per broker, see [Security posture](Broker-Setup#security-posture) |
| `manifold_pipeline_messages_total` | per-route pipeline counters, `result` = `matched`, `routed`, `delivered`, `rejected`, `error`, `loop_blocked` |
| `manifold_pipeline_pending_points` (`route`) | points a route handed to a historian target that are still waiting (queued or spilled) |
| `manifold_outbox_points_total`, `manifold_outbox_queued_points`, `manifold_outbox_pending_points`, `manifold_outbox_spill_bytes` | historian store-and-forward: `result` = `written`, `spilled`, `dropped`; queue depth; points waiting in memory and on disk; spill size |
| `manifold_recorder_points_total` | points per recording |
| `manifold_contract_checks_total`, `manifold_contract_violations_total` | schema contracts |
| `manifold_alert_events` | events in the in-memory alert ring |
| `manifold_alerts_active` (`state`, `severity`), `manifold_alerts_unacknowledged` (`severity`) | active alarms; firing alarms nobody has acknowledged (see [Alerts](Alerts#metrics)) |
| `manifold_alert_transitions_total` (`state`, `severity`), `manifold_alert_history_bytes`, `manifold_alert_history_write_errors_total` | alert events since start; the alarm history on disk |
| `manifold_binding_published_total`, `manifold_binding_suppressed_total`, `manifold_binding_errors_total` | per mapping (labelled by the first 8 characters of its binding id): publishes, samples suppressed by report-by-exception, publish errors |
| `manifold_device_up`, `manifold_device_connects_total`, `manifold_device_requests_total`, `manifold_device_timeouts_total` | per device |
| `manifold_device_exceptions_total` | protocol exceptions, by `code` |
| `manifold_device_cycle_ms`, `manifold_device_overruns_total` | per poll `group` |
| `manifold_device_quarantined_tags` | tags currently quarantined |
| `manifold_driver_host_up`, `manifold_driver_host_restarts_total` | per driver host (`host`, `protocol`) |

Device labels: `device` is the device name, `device_id` its first 8 characters, `protocol`.
Series are capped (500 devices, 500 mappings, 500 hosts, 16 poll groups and 16 exception codes
per device) so a misbehaving device cannot create an unbounded number of series. A parked driver shows as
`manifold_driver_host_up 0` with a climbing restart counter; a stalled device as
`manifold_device_up 0` or a growing `manifold_device_overruns_total`. The historian's
dead-letter count is **not** a Prometheus series (it is on the Historians tab).

> The Overview figures are not polled: engine numbers are pushed over the existing
> socket every 2 s, only while a client is connected. The **Health**
> page reads the `/metrics` endpoint directly for the full set (process and
> per-broker readings the socket stream does not carry).

## Configuration as code

```mermaid
flowchart LR
    DEV[dev instance] -->|export| J[JSON document<br/>secrets stripped]
    J -->|review in git| PR[pull request]
    PR -->|import| PROD[prod instance<br/>stored secrets preserved]
```

**Settings → Configuration** (**Export config**; and **Import config** under *Danger zone*) exports the whole configuration (pipelines, models,
historians, recordings, contracts, bindings, **devices and device profiles**,
mounts, alert rules) as one JSON document with secrets stripped. Import merges
by id and keeps stored secrets when the incoming document carries a null.

Secrets are stripped by field **name**, one shared rule for export and audit
(anything matching `pass`, `token`, `secret`, `key`, `credential`, `cert`,
`authorization`, `webhook`, plus `ca` and `pfx`), at any depth, and passwords in
URLs. Import is validated whole before anything is applied (ids, sizes, depth,
prototype-polluting keys); one bad item rejects the document with a 400.

Device and profile **tag keys** (`tags` and `ownTags` lists) are identifiers,
not secrets, and are kept in an export; a secret nested inside a tag, or a
`key` anywhere else (a TLS private key in a broker profile), is still stripped.
Imported configuration **applies immediately**: mappings are reconciled and
devices re-applied without a restart. The import asks to confirm (*Import and overwrite*)
because anything with a matching id is overwritten.

## Alerts

Alert rules, active alarms, acknowledgement and the durable alarm history are described in
**[Alerts](Alerts)**, with their metrics and API.

## Broker health in operation

Two optional read-outs per MQTT broker, both described in [Broker setup](Broker-Setup):

- **Canary.** Alert on `manifold_broker_canary_state{state="failing"} == 1` (probes are not coming back
  although the session is connected) and watch `manifold_broker_canary_latency_ms{quantile="0.95"}`.
  `not-permitted` means an ACL refusal, not an outage. The canary **publishes** to the broker, so it is
  off until someone turns it on per broker. Its traffic is kept out of the topic tree, the UNS,
  recordings, pipelines, mappings and the broker message counters.
- **Security posture.** Alert on `manifold_broker_posture_findings{severity="high"} > 0`. The
  assessment reads settings and the live session only; it adds no traffic.

## Concurrent edits, duplicates and references

- **Two people editing the same item.** Every stored object (brokers, OPC UA endpoints, devices, device profiles, mappings, routes, models, historians, recordings, contracts, alert rules) carries an integer `rev` that the store raises on each write, and `updatedAt`. Send the `rev` you loaded in the body of a `PUT` / `POST` with an id (or as `If-Match`); if the stored `rev` differs the answer is `409 { error, code: "stale", current }`, where `current` is the stored object exactly as the matching `GET` shows it (secrets redacted). The UI then shows what changed elsewhere and offers **Keep mine (overwrite)**, **Take theirs** or **Cancel**. A request **without** `rev` keeps last-write-wins, so existing scripts work. Config import bypasses the check but bumps revisions. Older stored data counts as `rev` 0.
- **Duplicate broker connections.** `POST /api/mqtt/brokers` (and `PUT` that would make one) is refused with `409 { code: "duplicate", existing }` when another connection has the same protocol, host, port, WebSocket path, username and subscribe filter. Two connections to one broker with different filters or users are allowed.
- **Dangling references.** Saving a route, model, recording, contract or alert rule that names a broker or historian that does not exist is a `400` naming it. Deleting a broker that is still used is a `409` naming the users (routes, mappings, recordings, alert rules, models, contracts, Sparkplug host sessions). Objects whose reference was lost (after an import or a manual edit of the data directory) are marked **Broken reference** with the missing id; the server logs them at startup.

## Device drivers in operation

- Each protocol's driver runs in its **own child process** supervised by the
  server; see [Devices and Drivers](Devices-and-Drivers). A crashing driver
  restarts with a growing delay and is **parked** after more than five crashes
  in a minute (the Devices page says so; saving the device set again retries).
  A hung driver is killed after missing heartbeats.
- A device can run in its own process (useful for a flaky gateway): tick **Run
  this device in its own driver process** under **Advanced** in the device form
  (stored as `"isolate": true`). Modbus **Unmapped register ranges** are in the same section.
- **Saving a device validates it against its driver** (options, limits, S7 rack and slot), names must be unique, and
  `POST /api/devices/bulk` (the profile table and Discovery's **Add all**) is all-or-nothing, at most 200 rows.
- **Profiles** are admin-only to create, edit and delete. Editing a profile
  re-applies it to every instance atomically and is refused if any instance
  would break; deleting one is refused while a device or a mapping uses it.
- **Discovery of devices** is opt-in and sends one read-only identification
  request per ticked protocol per address (see
  [Devices and Drivers](Devices-and-Drivers#finding-devices-on-the-network-discovery)).
  It is intrusive on an OT network: scan small ranges in a window. It follows
  the egress guard (private ranges need `MANIFOLD_ALLOW_PRIVATE_TARGETS=1`;
  loopback needs `MANIFOLD_ALLOW_LOOPBACK_DEVICES=1`). The UDP kinds (BACnet/IP, CoAP,
  SNMP) are each opt-in on their own; the SNMP probe sends the community `public`.
- **Device secrets** (HTTP passwords and tokens, SNMP communities and v3 passwords, the
  bridge servers' bearer token) are stored in `profiles.json` and answered as `null` by
  every API call; leave the field blank on edit to keep the stored value.
- **Experimental drivers.** Every driver except Modbus TCP is experimental: it has not been
  verified on real hardware. Run it against a real device with the checklist in
  [Verifying on real hardware](Verifying-on-Real-Hardware) before relying on it.
- Device setup is admin-only and audited like any other change. A viewer can
  read devices and live values; `POST /api/devices/validate-tags` is the only
  device POST a viewer may call.
- Saved OPC UA connections are **supervised**: after a restart, or a lost
  session, Manifold keeps retrying (1 s growing to 60 s, jittered) until you
  delete the connection, and re-creates its monitored items. A first connect you
  start from the UI that fails is reported and not kept.
- Device health is on `/metrics` (see [Prometheus](#prometheus)) and on the
  Devices page and `GET /api/devices` (state, cycle times, overruns, quarantined
  tags with their reasons, last error and its time).
- **Retained topics**: a mapping clears what it published when it is deleted,
  disabled or renamed; the owned topics are recorded in `binding-retained.json`, so an edit
  made while Manifold was down is cleaned up once the broker is connected (at most 20,000
  recorded topics per broker; [details](Mapping-to-the-UNS#retain-and-what-is-cleaned-up)).

## Limits that protect the server

| Limit | Default | Setting | When it is reached |
|---|---|---|---|
| Topics per broker | 2,000,000 | (fixed) | New topics are dropped and counted, a `topic-cap-reached` event is raised and the server logs a warning |
| Idle-topic eviction | off | `MANIFOLD_TOPIC_IDLE_TTL_MS` (milliseconds) | When set, topics silent for longer than this are forgotten by a background sweep, freeing their slots (so a namespace with churning topics does not slowly fill the cap) |
| Retained payload per topic | 256 KB | `MANIFOLD_MAX_PAYLOAD_BYTES` | Larger payloads are truncated for storage and preview |
| MQTT 5 property entries | 200,000 | `MANIFOLD_MAX_MSG_PROPS` | New topics' properties are refused and counted (`droppedProps`) |
| Sparkplug un-coalesced queue | 5,000 messages / 8 MiB per 100 ms flush | `MANIFOLD_SPARKPLUG_QUEUE_MAX`, `MANIFOLD_SPARKPLUG_QUEUE_BYTES` | A topic falls back to latest-wins for that window; `sparkplugCoalesced` counts the affected messages |
| Historian HTTP calls | 15 s | `MANIFOLD_HISTORIAN_TIMEOUT_MS` | The write fails and spills |
| Codec payload size | 256 KiB | `MANIFOLD_CODEC_MAX_BYTES` | The payload is not decoded and stays as it arrived (counted as failed); decoding is also bounded to 32 levels and 100,000 items |
| Codec auto-detection | on | `MANIFOLD_CODEC_AUTODETECT=0` turns it off | CBOR and MessagePack without a binding are then left as they arrived |
| IoT devices / tags per broker | 2,000 / 50,000 | `MANIFOLD_IOT_MAX_DEVICES`, `MANIFOLD_IOT_MAX_TAGS` | New devices or tags are not added and the drop is counted |
| Alert history on disk | 8 MiB (two segments) | `MANIFOLD_ALERT_HISTORY_MAX_BYTES` | The oldest events are dropped |
| Trends CSV export | 1,000,000 rows | `MANIFOLD_EXPORT_MAX_ROWS` | The file stops with a `# Truncated` line |
| Historian outbox in memory | 5,000 points per historian | (fixed) | The oldest queued points go to the spill files on disk (nothing is dropped) |
| Historian outbox on disk | 20 MiB per historian | (fixed) | The historian's drop policy decides: drop new points (default) or the oldest; counted as `dropped` with the reason in `lastError`, shown on the Overview |
| Dead letters | 5 MiB per historian | (fixed) | The oldest dead letters are evicted and counted |
| A file recording | 50 MiB (two segments) | per recording (`maxBytes`) | The older segment is replaced; recording continues |
| Audit log | 10 MiB per file, 5 files | `MANIFOLD_AUDIT_MAX_BYTES`, `MANIFOLD_AUDIT_KEEP` | The oldest file is dropped |
| Driver process heap | 512 MiB per driver process | `MANIFOLD_DRIVER_MAX_HEAP_MB` (0 = Node.js default) | That driver process dies of heap exhaustion and is restarted with backoff, then parked |
| Shutdown | 10 s | `MANIFOLD_SHUTDOWN_TIMEOUT_MS` | The process writes the configuration and exits 2 |
| Flush after a fatal error | 3 s | `MANIFOLD_CRASH_FLUSH_MS` | The process exits 1 without waiting longer |
| Event-loop lag warning | 1000 ms | `MANIFOLD_EVENT_LOOP_WARN_MS` | A warning in the log (at most once a minute) |

See the full list of settings in the
[README](https://github.com/zbest1000/manifold#configuration).

## Data directory

`MANIFOLD_DATA_DIR` holds everything Manifold remembers. Default: `server/data/` when started with
`npm start`, `<release folder>/data` when started with `bin/manifold`, `/var/lib/manifold` (Linux
service), `/usr/local/var/manifold` (macOS service), `C:\ProgramData\Manifold\data` (Windows),
`/data` (Docker image). Files are written 0600 and folders 0700.

| File or folder | What it is | How it is written |
|---|---|---|
| `profiles.json` | the whole configuration (brokers, devices, mappings, routes, historians, alert rules, ...) | replaced atomically; previous version kept as `profiles.json.bak`, time-spaced copies `profiles.json.bak.1` ... `.5` |
| `outbox/` | historian points waiting for delivery (`<historian>.<seq>.seg`), the delivery cursor (`<historian>.cursor`), dead letters | segments append-only and fsynced; cursor replaced atomically |
| `alerts.jsonl`, `alerts.jsonl.1` | alert history | append-only |
| `recordings/` | file recordings | append-only |
| `audit.jsonl`, `.1` ... | audit log | append-only, one write per line |
| `binding-retained.json` | retained topics owned by mappings | replaced atomically |
| `history.json` | recent messages per broker, for the detail views after a restart | replaced atomically |
| `pki/` | OPC UA application certificate, private key and trust lists | written by the OPC UA library |
| `manifold.lock` | which process uses the directory (see [One Manifold per data directory](#one-manifold-per-data-directory)) | created at start, removed at exit |

> The profiles file contains connection credentials, and `pki/own/private`
> holds the OPC UA private key. Protect the host, and back the directory up.

**When the data directory cannot be written** (disk full, permissions, a read-only mount): a
configuration change is still applied to the running server, but the request that made it is
answered **503** with `"code": "not-persisted"` instead of 2xx, so the UI and scripts see that it was
not saved. `GET /api/system/status` answers `"status": "degraded"` with `storage.profiles`
(configuration) and `storage.alertJournal` (alert history) saying which store failed and why;
Overview lists each under **Needs attention** and the Health page shows a banner *Storage degraded:
changes are not being saved*. The server keeps serving. Free space or fix the permissions: the next
save writes everything held in memory. Until then, those changes are lost on restart. At start-up
an unwritable or missing-and-uncreatable data directory stops the server with exit code 5 and a
message naming the directory and the user.

## Running as a service

> **Installing for the first time?** Follow the [Install guide](Install-Guide), which goes through it step by
> step. This section is the reference for it.

Manifold is one Node.js process (plus one child process per device-driver protocol, which it starts
and stops itself). Run it under a service manager so it starts at boot and is restarted when it
exits. Everything below is in the `service/` folder of the release archive and the repository.
The release archives (`manifold-<version>.tar.gz` for Linux and macOS, `.zip` for Windows) need only
Node.js 20.19 or newer; each contains `INSTALL.txt` with the shortest instructions.

| Platform | Files | Install | Verified |
|---|---|---|---|
| Linux (systemd) | `service/linux/manifold.service`, `install.sh` | `sudo ./service/linux/install.sh` | **not run under a real systemd yet**. The unit passes `systemd-analyze verify` and `systemd-analyze security` (exposure 4.8, "OK"); the script passes shellcheck and `--dry-run` |
| Docker | `service/docker/compose.yml`, `.env.example` | `docker compose up -d` | the image is published with each release, but **the image and `compose.yml` have not been run on a real machine yet**. The compose file passes `docker compose config` |
| Windows | `service/windows/install.ps1`, `uninstall.ps1`, `run-manifold.ps1` | `.\service\windows\install.ps1` (as administrator) | **not tested on Windows** |
| macOS (launchd) | `service/macos/com.manifold.server.plist`, `install.sh` | `sudo ./service/macos/install.sh` | **not tested on macOS**. The script passes shellcheck and `--dry-run` |
| Any, by hand | `bin/manifold`, `bin/manifold.cmd` | `./bin/manifold` | tested (`server/test/launcher.test.js`) |

The full list of what is unverified is in
[Known issues](https://github.com/zbest1000/manifold/blob/main/docs/KNOWN-ISSUES.md).

### The launcher: `bin/manifold`

`bin/manifold` (Linux, macOS) and `bin\manifold.cmd` (Windows) check the Node.js version (exit 8 with
a message when it is missing or older than 20.19), load a settings file and start the server in the
foreground. The settings file is `MANIFOLD_ENV_FILE` if set, otherwise `manifold.env` next to `bin/`.
Its lines are `KEY=VALUE` and `#` starts a comment. Nothing in it is executed, and a variable already
set in the environment wins. `manifold.env.example` lists every common setting. Without
`MANIFOLD_DATA_DIR` the launcher uses `<release folder>/data`. `MANIFOLD_NODE` names the Node.js
program when `node` on the PATH is not the right one (the service installers set it).

```bash
bin/manifold --version             # manifold 1.3.0
bin/manifold --check               # Node.js, data directory, lock, profiles.json, port, UI; starts nothing
bin/manifold --print-token-help    # how to create and set the access token
```

`--check` exits 0 when everything passed and 1 otherwise, and prints what would start, for example
`Would start: Manifold 1.3.0 on 0.0.0.0:5000, data directory /var/lib/manifold, token required.`

### Linux (systemd)

```bash
tar -xzf manifold-1.3.0.tar.gz
cd manifold-1.3.0
sudo ./service/linux/install.sh
```

`install.sh` does this, in order:

1. Checks that it runs as root, that systemd is running and that Node.js 20.19+ is installed
   system-wide. A Node.js under `/root` or `/home` (an `nvm` install, for example) is refused,
   because the service account cannot use it.
2. Creates the system user `manifold`.
3. Copies the app to `/opt/manifold` (owned by root, read-only for the service).
4. Creates `/var/lib/manifold` (0700, owned by `manifold`).
5. Writes `/etc/manifold/manifold.env` (0600, root) with a freshly generated 64-character token
   **only if that file does not exist**, and prints the token once.
6. Installs `/etc/systemd/system/manifold.service` plus a drop-in
   `manifold.service.d/10-node.conf` that pins the Node.js program it checked.
7. Enables and starts the service, waits up to 60 s for `/ready`, and prints the address.

Running it again is safe.

| Command | What it does |
|---|---|
| `sudo ./service/linux/install.sh --upgrade` | from the new version's folder: stop, replace `/opt/manifold`, start, wait for `/ready`. Settings and data are kept |
| `sudo ./service/linux/install.sh --uninstall` | stop, disable, remove the unit and `/opt/manifold`. Keeps `/etc/manifold` and `/var/lib/manifold` |
| `sudo ./service/linux/install.sh --uninstall --purge` | also removes the settings, the data and the `manifold` user |
| `./service/linux/install.sh --dry-run [--upgrade\|--uninstall]` | prints every action, changes nothing, needs no root |
| `systemctl status manifold`, `journalctl -u manifold -f` | state and log (the log goes to the journal) |
| `sudo systemctl restart manifold` | after editing `/etc/manifold/manifold.env` |

**Restart.** The unit has `Restart=always` with `RestartSec=2` growing to 60 s while it keeps failing
(`RestartSteps`, `RestartMaxDelaySec`; these need systemd 254 or newer, and older versions warn about
the two keys and use a fixed 2 s). `StartLimitIntervalSec=0` means it never stops retrying.

**Stop.** `KillMode=mixed`: SIGTERM goes to Manifold only, which stops its driver processes and
flushes its files. Whatever is left after `TimeoutStopSec=20` gets SIGKILL.

**Hardening.** `NoNewPrivileges`, an empty
`CapabilityBoundingSet` (Modbus 502 and S7 102 are outbound connections, BACnet/SNMP/CoAP use
ephemeral UDP ports: no capability is needed), `ProtectSystem=strict` with
`ReadWritePaths=/var/lib/manifold`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, kernel and
cgroup protection, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK` (netlink lists the
network interfaces for Discovery), `LockPersonality`, `UMask=0077`, `LimitNOFILE=65536`.
`MemoryDenyWriteExecute` is not set (it breaks Node.js); `MemoryMax` is left as a commented
suggestion to size per plant. Listening on a port below 1024 is not possible with this unit (no
`CAP_NET_BIND_SERVICE`): keep 5000 and put a reverse proxy in front for 80/443.

### Docker

```bash
cd manifold-1.3.0/service/docker      # or copy compose.yml and .env.example anywhere
cp .env.example .env                  # then set MANIFOLD_AUTH_TOKEN= in .env (openssl rand -hex 32)
docker compose up -d
docker compose ps                     # "healthy" once /ready answers
```

`compose.yml`:

- pins the image to the release (`ghcr.io/zbest1000/manifold:1.3.0`). To upgrade, change the tag and
  run `docker compose up -d`;
- restarts with `unless-stopped` and runs with `init: true`;
- reads the token from `.env` and **refuses to start without one**;
- publishes the port on `127.0.0.1` only. Change `"127.0.0.1:5000:5000"` to `"5000:5000"` to reach
  it from the network;
- keeps the data in the named volume `manifold-data`;
- runs with a read-only root file system and a tmpfs `/tmp`, drops every capability and sets
  `no-new-privileges`;
- gives the shutdown 20 s (`stop_grace_period`) and checks health with `/ready`.

The image runs as the `node` user with the
app files owned by root (so the app folder is read-only to the server) and has `tini -s` as PID 1,
which forwards signals and reaps orphans whether or not Docker adds its own init. The image's
`HEALTHCHECK` uses `/ready` too.

### Windows

Windows services must implement the Service Control Manager protocol, which Node.js does not, so
`sc.exe create ... binPath= node.exe` produces a service that fails to start (error 1053). Three
ways remain:

1. **A scheduled task** (what `install.ps1` does; nothing extra to download): the task `Manifold`
   starts at boot as the built-in `LOCAL SERVICE` account (no password, few rights) and runs
   `service\windows\run-manifold.ps1`, which loads `C:\ProgramData\Manifold\manifold.env`, starts
   Node.js, and starts it again 2 s after it exits, backing off to 60 s while it keeps failing (a
   run of more than 5 minutes resets the pause). Task Scheduler restarts the supervisor itself every
   minute should it stop. Drawbacks: it does not appear in `services.msc`, and stopping the task is
   a hard stop, because Windows has no SIGTERM. Manifold's files are written to survive that (see
   [below](#what-happens-when-it-crashes-or-the-power-fails)), but historian points still in memory
   can be lost.
2. **NSSM or WinSW**, which you download yourself: a real Windows service that runs `node.exe
   server\index.js` and, on stop, sends Ctrl+C, which Manifold handles as a graceful shutdown. Point
   it at `C:\Program Files\Manifold\server\index.js`, set the working folder to `...\server`, set
   `MANIFOLD_DATA_DIR` and your token as environment variables, and set restart on exit.
3. Plain `sc.exe` with `node.exe`: does not work (above).

```text
# PowerShell, "Run as administrator", in the unzipped manifold-1.3.0 folder
Set-ExecutionPolicy -Scope Process Bypass
.\service\windows\install.ps1
```

`install.ps1` checks Node.js 20.19+ (installed for all users), copies the app to
`C:\Program Files\Manifold`, creates `C:\ProgramData\Manifold\manifold.env` with a fresh token if it
does not exist (readable by Administrators, SYSTEM and LOCAL SERVICE only), gives LOCAL SERVICE
write access to `C:\ProgramData\Manifold\data` and `...\logs`, registers and starts the task, waits
for `/ready`, and prints the address, the token and the firewall command to allow the port. Running
it again from a newer folder upgrades. **Not tested on Windows.**

- Log: `C:\ProgramData\Manifold\logs\manifold.log` (rotated at 10 MB, three old files).
- Restart after changing the settings: `Stop-ScheduledTask Manifold; Start-ScheduledTask Manifold`.
- Remove: `& 'C:\Program Files\Manifold\service\windows\uninstall.ps1'` (add `-Purge` to delete
  settings and data).

### macOS (launchd)

```bash
tar -xzf manifold-1.3.0.tar.gz
cd manifold-1.3.0
sudo ./service/macos/install.sh
```

`install.sh` creates the hidden user `_manifold`, copies the app to `/usr/local/manifold`, writes
`/usr/local/etc/manifold/manifold.env` (0600) with a fresh token if it does not exist, installs
`/Library/LaunchDaemons/com.manifold.server.plist` (`KeepAlive`, `ThrottleInterval` 10 s,
`ExitTimeOut` 20 s, log `/usr/local/var/log/manifold/manifold.log`) and starts it.
**Not tested on macOS.**

- Data: `/usr/local/var/manifold`.
- Restart: `sudo launchctl kickstart -k system/com.manifold.server`.
- Remove: `sudo ./service/macos/install.sh --uninstall [--purge]`.

### Health endpoints

| Endpoint | Meaning | Token |
|---|---|---|
| `GET /health` | liveness: the process answers | never needed |
| `GET /ready` | readiness: 200 `{"status":"ready","version":"..."}` once every store is loaded and the HTTP listener is up; 503 `{"status":"starting"}` before that, and 503 `{"status":"stopping"}` once a shutdown has begun | never needed |

Service managers, load balancers and container orchestrators should use `/ready` (the Docker
`HEALTHCHECK`, `compose.yml` and the install scripts do). `GET /api/system/status` (token needed)
adds the process facts: version, pid, start time, data directory, readiness, event-loop lag, and
`notices` when the configuration was restored from a backup or a stale lock was taken over.

### Exit codes

Every service manager above restarts on any exit; the code says why it stopped.

| Code | Meaning |
|---|---|
| 0 | clean shutdown after SIGTERM or SIGINT |
| 1 | fatal internal error (`uncaughtException` / `unhandledRejection`): logged with the stack, durable state flushed, exit so a clean process starts |
| 2 | shutdown forced: a second SIGTERM/SIGINT, or the shutdown took longer than `MANIFOLD_SHUTDOWN_TIMEOUT_MS` |
| 3 | the port is already in use |
| 4 | the port or address cannot be bound (permission denied, `MANIFOLD_HOST` not on this machine) |
| 5 | the data directory cannot be created or written |
| 6 | another Manifold is using the data directory |
| 7 | `profiles.json` is damaged and no backup could be restored |
| 8 | Node.js missing or older than 20.19 (`bin/manifold`) |
| 9 | a setting is malformed: `MANIFOLD_PROXY`, `MANIFOLD_NO_PROXY` or `MANIFOLD_PROXY_CA` ([Behind a proxy](#behind-a-proxy)) |

Codes 3 to 7 and 9 print one line starting `[manifold] FATAL:` that says what to do; code 8 comes from the
launcher, which prints `manifold: Node.js was not found ...` or `manifold: Node.js ... is too old ...`.
The [Install guide](Install-Guide#11-if-something-goes-wrong) lists each message with what to do about it.

### Shutdown and crash policy

**SIGTERM or SIGINT** (`systemctl stop`, `docker stop`, Ctrl+C): readiness turns 503, the listener
stops accepting connections, and idle keep-alive connections and sockets are closed. Then these are
stopped or written, in order:

1. the history snapshot;
2. the alert journal;
3. pipelines and recordings (files closed);
4. the historian outbox (a short last delivery attempt, at most 3 s, then every point still in
   memory is written to the spill files);
5. the engines;
6. the driver processes (asked to stop, SIGKILL after 3 s);
7. Sparkplug death certificates, historian pools, the audit log, MQTT and OPC UA;
8. a final configuration write.

The process then exits 0. All of it must finish within `MANIFOLD_SHUTDOWN_TIMEOUT_MS` (default
10 000 ms); otherwise the process writes the configuration and exits 2, naming the step that hung.
A second signal exits 2 at once (after writing the configuration).

**A fatal error** (an exception or a rejected promise nothing handled): the process is in an unknown
state and does not continue. It logs the error with its stack, stops accepting connections, writes
the configuration, spills queued historian points, flushes the alert journal and the recordings
(at most `MANIFOLD_CRASH_FLUSH_MS`, default 3000 ms) and exits 1. The service manager starts a fresh
process.

**Errors a client can trigger are contained where they happen** and never reach that point. A
rejected promise or a throw in any HTTP route answers that request with 500. A malformed Socket.IO
packet (for example `null` where an object is expected) is answered with an `error-message` event on
that socket and counted (`process.socketErrors` in `/api/system/status`).

**Listen errors** (port in use, permission denied, wrong address) and **start-up errors** (data
directory, lock, damaged configuration) print one line and exit with the codes above.

### One Manifold per data directory

Two servers writing the same `profiles.json`, outbox and journals would corrupt them, so the
server takes `<data dir>/manifold.lock` before it opens anything. The lock holds the pid, the
process start time (Linux), the host name, the start date and the version; it is created atomically
and refreshed every 10 s. A second instance on the same directory exits 6 with
`[manifold] FATAL: another Manifold (pid ... on ..., started ...) is already using the data directory ...`.
A lock left by a process that died without removing it (SIGKILL, power cut, OOM kill) is taken over
automatically, with a warning in the log and a notice in `/api/system/status`, in any of these cases:

- the recorded pid is not running;
- it is this process's own pid (a container restarted with the same pid);
- on Linux, the process now running under that pid started at another time (the pid was reused);
- the lock belongs to another host and has not been refreshed for 60 s (a data directory on a
  network share, or a re-created container with a new host name).

If you are certain no Manifold runs and it still refuses, delete `manifold.lock`.

## What happens when it crashes or the power fails

The guarantees below are tested by `server/test/crash-recovery.test.js`. It kills the server with
SIGKILL at random moments under load and restarts it, 25 times in every test run
(`MANIFOLD_KILL_ITERATIONS` for more), and checks that no acknowledged configuration change and no
point that was on disk is lost. It then stops the server with SIGTERM under load and checks that
nothing is lost.

- **Configuration.** A change is written to disk (temp file, fsync, rename, directory fsync) before
  its HTTP answer is sent, so a change that was answered 2xx survives a crash or power cut at any
  moment; a crash leaves `profiles.json` as the version before or after the last write, never a mix
  or an empty file. On start, a damaged `profiles.json` is copied aside as
  `profiles.json.corrupt-<timestamp>` and the newest valid of `profiles.json.bak` (the previous
  version, kept on every save) and `profiles.json.bak.1..5` (time-spaced copies) is restored, with a
  line in the log, a notice in `/api/system/status` and an item on the Overview. If none is valid the
  server **refuses to start** (exit 7) and leaves the files where they are, rather than start a plant
  with an empty configuration; restore a backup, or move `profiles.json` (and its `.bak` files) away
  to start empty on purpose. A missing `profiles.json` with backups present is restored from them; a
  missing one with no backups is a first start.
- **Historian points (store-and-forward).** A point is durable from the moment it is in the outbox
  spill on disk: when a write to the historian fails, when the memory queue overflows, and at every
  clean shutdown or fatal-error exit. A durable point is delivered at least once; it is delivered
  twice only when the crash came after the historian accepted its batch and before the cursor was
  updated (at most one batch, 1000 points, per crash). Points still in memory, not yet sent and not
  yet spilled, are lost on a hard kill or power cut: up to one flush interval (2 s) of traffic, or up
  to 5000 queued points per historian while a write to a slow historian is in flight. A clean stop
  loses none of them.
- **Alert history, recordings, audit log** are append-only. A crash can tear the last line; readers
  skip a torn line and the next record starts on a new line. The alert journal writes every 250 ms,
  so up to 250 ms of alert events can be lost on a hard kill; active alarms are then ended by the
  restart (`ended by restart` in the history).
- **Temp files** of an interrupted write (`*.tmp`) are deleted at the next start.
- **After a restart** saved brokers, OPC UA servers and devices reconnect on their own (OPC UA with
  backoff), mappings and routes resume, and the driver processes of the killed server are gone (they
  exit as soon as the channel to their parent closes; the kill test checks this after every kill).

A power cut relies on the same fsync calls, but **it has not been tested by cutting power**. Disks
or controllers that acknowledge writes they have only cached can still lose the last writes.

### Device drivers that crash, hang or leak

Each driver protocol runs in its own child process (see [Device drivers in
operation](#device-drivers-in-operation)). A driver process that crashes, stops answering heartbeats
(killed after three missed heartbeats) or exhausts its heap (each driver process is capped at
`MANIFOLD_DRIVER_MAX_HEAP_MB`, default 512 MiB, so a leak kills that process, not the machine) is
restarted with backoff (0.5 s doubling to 30 s); after more than 5 failures in a minute it is
**parked**: its devices show the reason, the Devices page shows a banner with a **Restart** button,
the Overview lists it under Needs attention, and `POST /api/devices/hosts/<hostId>/resume` restarts
it (as does saving a device of that protocol). The main process keeps serving throughout.

### Event-loop lag

Everything shares one event loop. `/metrics` has `manifold_event_loop_lag_seconds{stat="max"|"mean"}`
(the worst and the average lag over the last 5 s) and `manifold_event_loop_slow_windows_total`, and
the log gets a warning, at most once a minute, when the lag passes `MANIFOLD_EVENT_LOOP_WARN_MS`
(default 1000 ms).

### Upgrade

Back up the data directory first (below). Then:

- **Linux service:** unpack the new archive, `sudo ./service/linux/install.sh --upgrade`.
- **Windows:** run `install.ps1` from the new folder. **macOS:** run `install.sh` from the new folder.
- **Docker:** change the image tag in `compose.yml`, `docker compose up -d`.
- **By hand:** stop Manifold, unpack the new version next to the old one, copy `manifold.env` (and
  `data/` if you kept the default data directory inside the folder) into it, start it.

Settings and data stay where they are; a newer version reads the older files. Read the release
notes for behaviour changes.

### Backup and restore

Back up the whole data directory. The files that matter: `profiles.json` (the configuration; with
its `.bak` files), `pki/` (the OPC UA certificate and its private key: without it, OPC UA servers that
trusted Manifold must trust a new certificate), `outbox/` (points not yet delivered to historians),
`recordings/`, `alerts.jsonl*`, `audit.jsonl*`, `binding-retained.json`. Also back up the settings
file (`/etc/manifold/manifold.env` and so on): it holds the token.

- **Consistent copy:** stop Manifold (`systemctl stop manifold`, `docker compose stop`, ...), copy the
  folder, start it again. Copying while it runs gives a usable `profiles.json` (it is only ever
  replaced whole) but the outbox and journals may be mid-write.
- **Configuration only, while running:** `GET /api/system/config/export` (see
  [Configuration as code](#configuration-as-code)); secrets are not included.
- **Docker volume:** `docker compose stop && docker run --rm -v manifold-data:/data -v "$PWD":/backup
  busybox tar czf /backup/manifold-data.tgz -C /data . && docker compose start`.
- **Restore:** stop Manifold, put the files back in the data directory, make them owned by the
  service user (`sudo chown -R manifold:manifold /var/lib/manifold` on Linux), remove a leftover
  `manifold.lock` if you copied one, start it.

## Docker image

Every `v*` tag publishes `ghcr.io/zbest1000/manifold`: the server and the built UI
in one container. The image sets no token and no `MANIFOLD_HOST`, so without
`MANIFOLD_AUTH_TOKEN` it binds `127.0.0.1` inside the container and a published
port reaches nothing (`service/docker/compose.yml` sets both, see [Docker](#docker)):

```bash
docker run -p 5000:5000 \
  -v manifold-data:/data \
  -e MANIFOLD_AUTH_TOKEN=$(openssl rand -hex 24) \
  ghcr.io/zbest1000/manifold:1.3.0
```

The image sets `MANIFOLD_DATA_DIR=/data`. Mount a volume there, or your
profiles, history, spill files and PKI are lost with the container. The image's
`HEALTHCHECK` calls `/ready`, which answers without a token; `/health` is the
liveness probe. `tini` is PID 1, so signals reach Node and orphans are reaped.
`docker stop` waits 10 s by default; give it `-t 20` (or `stop_grace_period` in
compose) so a slow shutdown is not cut short.
