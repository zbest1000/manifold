const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config({ quiet: true }); // .env in the working directory, if any (without the banner dotenv prints by default)

// ---- Start-up checks (before any store touches the data directory) ---------------------------
// See services/lifecycle.js for the exit codes and the crash policy, and docs/wiki/Operations.md.
const lifecycle = require('./services/lifecycle');
const { EXIT } = lifecycle;
const VERSION = require('./package.json').version;
const DATA_DIR = path.resolve(process.env.MANIFOLD_DATA_DIR || path.join(__dirname, 'data'));
// Every store resolves the directory from the environment itself: pin it to the absolute path.
process.env.MANIFOLD_DATA_DIR = DATA_DIR;
// Outbound proxy settings (MANIFOLD_PROXY, MANIFOLD_NO_PROXY, MANIFOLD_PROXY_CA) are read once, here.
// A malformed value stops the start: silently running without the proxy would look like "the cloud
// broker does not connect" hours later. The message never contains the value (it may hold a password).
const outboundProxy = require('./services/outboundProxy');
try {
  outboundProxy.envConfig();
} catch (error) {
  if (error.code !== 'PROXY_CONFIG') throw error;
  lifecycle.die(EXIT.BAD_SETTING, error.message);
}
lifecycle.prepareDataDir(DATA_DIR);
// One Manifold per data directory: a second instance would corrupt profiles.json, the outbox and the journals.
const { DataDirLock } = require('./services/dataDirLock');
const dataLock = new DataDirLock(DATA_DIR, { version: VERSION });
try {
  dataLock.acquire();
} catch (error) {
  lifecycle.die(error.code === 'locked' ? EXIT.LOCKED : EXIT.DATA_DIR, error.message);
}
process.on('exit', () => dataLock.release());
if (dataLock.tookOver) console.warn(`[startup] took over a stale lock on ${DATA_DIR} (${dataLock.tookOver})`);
// Temp files from writes a crash interrupted (the lock guarantees no live writer owns them).
{
  const { removeStaleTemps } = require('./services/durableFile');
  const removed = [DATA_DIR, path.join(DATA_DIR, 'outbox')].flatMap((d) => removeStaleTemps(d));
  if (removed.length) console.warn(`[startup] removed ${removed.length} temp file(s) left by an interrupted write: ${removed.join(', ')}`);
}
// Express 4 drops the promise an async route returns; catch rejections so one request cannot end the process.
require('./services/asyncRoutes').install();

const MqttManager = require('./services/mqttManager');
const OpcuaManager = require('./services/opcuaManager');
const DiscoveryService = require('./services/discovery');
const CesmiiClient = require('./services/cesmiiClient');
const I3xClient = require('./services/i3xClient');
const ProfileStore = require('./services/profileStore');
const HistoryStore = require('./services/historyStore');
const { AlertEngine } = require('./services/alertEngine');
const { AlertHistory } = require('./services/alertHistory');
const { PipelineEngine } = require('./services/pipelineEngine');
const { scanBroken } = require('./services/references');
const Recorder = require('./services/recorder');
const Replayer = require('./services/replayer');
const { SchemaContracts } = require('./services/schemaContracts');
const ModelEngine = require('./services/modelEngine');
const HistorianOutbox = require('./services/historianOutbox');
const { AuditLog, redact } = require('./services/auditLog');
const { parseNamedTokens, roleAllows } = require('./services/authConfig');
const metricsExporter = require('./services/metricsExporter');
const SparkplugPublisher = require('./services/sparkplugPublisher');
const { TagBindings } = require('./services/tagBindings');
const { PayloadCodecs } = require('./services/codecs');
const { DeviceManager } = require('./services/deviceManager');
const { IotManager } = require('./services/iot/iotManager');
const { attachIotSource } = require('./services/bindingModel');

const mqttRoutes = require('./routes/mqtt');
const opcuaRoutes = require('./routes/opcua');
const systemRoutes = require('./routes/system');
const cesmiiRoutes = require('./routes/cesmii');
const i3xRoutes = require('./routes/i3x');
const unsRoutes = require('./routes/uns');
const alertRoutes = require('./routes/alerts');
const historianRoutes = require('./routes/historians');
const pipelineRoutes = require('./routes/pipelines');
const recorderRoutes = require('./routes/recorder');
const contractRoutes = require('./routes/contracts');
const codecRoutes = require('./routes/codecs');
const trendRoutes = require('./routes/trends');
const modelRoutes = require('./routes/models');
const tagRoutes = require('./routes/tags');
const deviceRoutes = require('./routes/devices');
const iotRoutes = require('./routes/iot');
const exportRoutes = require('./routes/exports');

const app = express();
// Behind a reverse proxy, name it (MANIFOLD_TRUST_PROXY: hop count or proxy addresses) so the rate limit,
// the auth-failure throttle and the audit log see each client instead of the proxy. Off by default.
{
  const { value, warning } = require('./services/trustProxy').parseTrustProxy(process.env.MANIFOLD_TRUST_PROXY);
  app.set('trust proxy', value);
  if (warning) console.warn(warning);
}
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: process.env.CLIENT_URL || 'http://localhost:3000',
    methods: ['GET', 'POST']
  },
  // A WebSocket is not covered by CORS: without this any page an operator opens could connect
  // (and, on an open instance, publish to brokers). See originAllowed / hostAllowed below.
  allowRequest: (req, callback) => callback(null, originAllowed(req.headers.origin, req.headers.host) && hostAllowed(req.headers.host))
});

// CORS: in production the client is served same-origin, so no cross-origin
// grants are needed at all; in dev the Vite server's origin gets access.
// A blanket cors() would let any website script an authenticated browser.
app.use(cors({ origin: process.env.CLIENT_URL || 'http://localhost:3000' }));

// Security headers. The Content-Security-Policy fits the built client (client/dist), which is
// same-origin and self-contained: scripts only from this origin (the theme pre-paint script is a
// file, not inline), no eval, workers from this origin or blob:, the Socket.IO connection to this
// origin. Inline styles stay allowed (React style attributes and the toast library's injected
// stylesheet). upgrade-insecure-requests is left out on purpose: plants serve Manifold over plain
// http on an IP address, where it would break every asset. The Vite dev client is served by Vite,
// not by this server. crossOriginResourcePolicy is relaxed so the dev client on a different port
// can still load assets.
app.use(
  helmet({
    // The built SPA is self-contained (no inline or third-party script; theme-init.js is a file),
    // so scripts are 'self' only: an injected <script> from a topic name or device label cannot
    // run. Inline styles stay allowed (React style props). No upgrade-insecure-requests: plants
    // reach Manifold over plain HTTP by IP, where it would break every request.
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"]
      }
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);

app.use(express.json({ limit: '10mb' }));

// General request rate limit — a coarse backstop against resource abuse (scan
// spam, wildcard-resolution floods) that the auth-failure bucket does not cover.
// Applies to the whole API; /metrics and /health stay unlimited for scrapers.
const apiLimiter = rateLimit({
  windowMs: Number(process.env.MANIFOLD_RATE_WINDOW_MS) || 60_000,
  max: Number(process.env.MANIFOLD_RATE_MAX) || 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — slow down' }
});

// ---- Authentication + roles -------------------------------------------------
// This is a CONTROL PLANE, not a viewer: the API can publish to brokers
// (including Sparkplug commands that actuate equipment), disconnect
// connections, and start network scans. Set MANIFOLD_AUTH_TOKEN to require a bearer
// token on every /api route and on the Socket.IO handshake. MANIFOLD_VIEWER_TOKEN
// (optional) grants a READ-ONLY role: GETs succeed, every mutation is 403.
// For teams, MANIFOLD_TOKENS holds NAMED tokens ("alice:s3cret:admin,grafana:tok:viewer")
// so each credential is individually revocable and audit entries carry who
// acted. Without any token the server runs open (dev convenience) and says so
// loudly at startup.
const AUTH_TOKEN = process.env.MANIFOLD_AUTH_TOKEN || '';
const VIEWER_TOKEN = process.env.MANIFOLD_VIEWER_TOKEN || '';
// MANIFOLD_TOKENS = name:token[:role], role admin|viewer (default admin). An
// unrecognised role is REJECTED (never treated as admin); a token may contain
// ':' only with an explicit role. See services/authConfig.js.
const TOKENS_PARSED = parseNamedTokens(process.env.MANIFOLD_TOKENS);
const NAMED_TOKENS = TOKENS_PARSED.tokens;
for (const message of TOKENS_PARSED.errors) console.error(`[auth] ${message}`);
// Fail closed: if tokens were configured at all (even if every entry was
// rejected), auth stays ON — a typo must never turn into an open server.
const AUTH_ENABLED = Boolean(AUTH_TOKEN || VIEWER_TOKEN || NAMED_TOKENS.length || TOKENS_PARSED.configured);

// Bind address (see server.listen below). With no token the control plane binds loopback only.
const HOST = process.env.MANIFOLD_HOST || (AUTH_ENABLED ? '0.0.0.0' : '127.0.0.1');
const LOOPBACK_BIND = /^(127(?:\.\d{1,3}){3}|localhost|::1)$/i.test(HOST);
const CLIENT_ORIGIN = process.env.CLIENT_URL || 'http://localhost:3000';
const LOOPBACK_NAME = /^(localhost|127(?:\.\d{1,3}){3}|::1)$/i;
const EXTRA_HOSTS = new Set(String(process.env.MANIFOLD_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));

function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') === -1 ? undefined : h.indexOf(']'));
  return h.split(':')[0];
}

/**
 * DNS rebinding guard for the open (no token), loopback-bound instance: a page on evil.example that
 * re-resolves to 127.0.0.1 is same-origin to the browser, so the only tell is the Host header.
 * Loopback names pass, plus MANIFOLD_ALLOWED_HOSTS (comma-separated). With a token, or when the
 * operator deliberately binds elsewhere, any Host is accepted (the token is the protection).
 */
function hostAllowed(hostHeader) {
  if (AUTH_ENABLED || !LOOPBACK_BIND) return true;
  const name = hostnameOf(hostHeader);
  return LOOPBACK_NAME.test(name) || EXTRA_HOSTS.has(name);
}

/** Browser origins allowed on the socket: none sent (tools), the dev client, or the page's own origin. */
function originAllowed(origin, hostHeader) {
  if (origin === undefined || origin === '') return true;
  if (origin === CLIENT_ORIGIN) return true;
  try {
    return new URL(origin).host === String(hostHeader || '').toLowerCase();
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  if (hostAllowed(req.headers.host)) return next();
  res.status(421).json({ error: 'Misdirected request: this unauthenticated instance answers only to localhost (set MANIFOLD_ALLOWED_HOSTS to add a name, or MANIFOLD_AUTH_TOKEN)' });
});

function timingEqual(candidate, expected) {
  if (typeof candidate !== 'string' || candidate.length === 0 || !expected) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** → { role, tokenName } or null. tokenName feeds the audit trail. */
function identityForToken(token) {
  if (!AUTH_ENABLED) return { role: 'admin', tokenName: 'open' };
  if (AUTH_TOKEN && timingEqual(token, AUTH_TOKEN)) return { role: 'admin', tokenName: 'admin' };
  if (VIEWER_TOKEN && timingEqual(token, VIEWER_TOKEN)) return { role: 'viewer', tokenName: 'viewer' };
  for (const t of NAMED_TOKENS) {
    if (timingEqual(token, t.token)) return { role: t.role, tokenName: t.name };
  }
  return null;
}

// Brute-force guard: a per-IP token bucket on FAILED auth attempts. Successful
// requests are never throttled — this only slows credential guessing.
const authFailures = new Map(); // ip -> { count, resetAt }
const AUTH_FAIL_LIMIT = 20;
const AUTH_FAIL_WINDOW_MS = 60_000;
function authFailureExceeded(ip) {
  const now = Date.now();
  let e = authFailures.get(ip);
  if (!e || now > e.resetAt) {
    e = { count: 0, resetAt: now + AUTH_FAIL_WINDOW_MS };
    authFailures.set(ip, e);
    if (authFailures.size > 10_000) authFailures.clear(); // bounded, coarse
  }
  e.count++;
  return e.count > AUTH_FAIL_LIMIT;
}

// Shared auth check used by BOTH the REST middleware and the Socket.IO
// handshake so the brute-force throttle and failure accounting can never drift
// between the two entry points.
// Returns { identity } on success or { throttled } / {} on failure.
function checkAuth(token, ip) {
  const identity = identityForToken(token);
  if (identity) return { identity };
  const throttled = authFailureExceeded(ip);
  return { throttled };
}

// The audit middleware is mounted BEFORE auth so rejected requests (401 bad
// token, 403 viewer, 429 throttled) are recorded too. The AuditLog is built
// with the other services further down, hence the lazy lookup.
app.use('/api', (req, res, next) => {
  const auditLog = app.locals.services?.audit;
  return auditLog ? auditLog.middleware()(req, res, next) : next();
});

app.use('/api', apiLimiter, (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const { identity, throttled } = checkAuth(token, req.ip);
  if (!identity) {
    if (throttled) {
      return res.status(429).json({ error: 'Too many failed authentication attempts — wait a minute' });
    }
    return res.status(401).json({ error: 'Unauthorized: missing or invalid bearer token' });
  }
  req.role = identity.role;
  req.tokenName = identity.tokenName;
  // Viewers: reads plus an explicit allowlist of read-only POSTs (historian
  // query, pipeline preview, subscription resolve, ...). See authConfig.js.
  if (!roleAllows(identity.role, req.method, req.path)) {
    return res.status(403).json({ error: 'Forbidden: viewer token is read-only' });
  }
  next();
});

// Acknowledged means on disk. The profile store coalesces writes (one write per tick); without
// this a 2xx could reach the client before the change was written, and a crash right after would
// lose a change the user saw succeed. So before any response to a mutating request leaves, pending
// configuration is written (fsynced). If that write fails (disk full, directory unwritable), a 2xx
// becomes a 503 saying so: the change is live in memory but not saved, and /api/system/status
// shows the error until a later write succeeds.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  let checked = false;
  const persist = () => {
    if (checked || !profiles?.dirty) return true;
    checked = true;
    profiles.flush();
    return !profiles.dirty;
  };
  const send = res.send;
  res.send = function sendAfterPersist(body) {
    if (!checked && res.statusCode < 300 && !persist()) {
      res.status(503);
      res.set('Content-Type', 'application/json; charset=utf-8');
      return send.call(this, JSON.stringify({
        error: `The change is active but could not be saved to disk (${profiles.persistError?.message || 'write failed'}); it will be lost on restart. See GET /api/system/status.`,
        code: 'not-persisted'
      }));
    }
    return send.call(this, body);
  };
  // Responses sent without res.send (res.end, streams): write before the headers go out.
  const writeHead = res.writeHead;
  res.writeHead = function writeHeadAfterPersist(...args) {
    persist();
    return writeHead.apply(this, args);
  };
  next();
});

// Serve the built SPA whenever it exists on disk — not gated on NODE_ENV, which
// nothing outside Docker sets; gated on it, `npm run build && npm start` would
// answer "Cannot GET /". A built client/dist is the signal, not an env var.
const clientDist = path.join(__dirname, '../client/dist');
const serveClient = fs.existsSync(path.join(clientDist, 'index.html'));
if (serveClient) {
  app.use(express.static(clientDist));
}

const mqttManager = new MqttManager(io);
const opcuaManager = new OpcuaManager(io);
const i3x = new I3xClient();
const discovery = new DiscoveryService(io, { i3x });
const cesmii = new CesmiiClient();
let profiles;
try {
  profiles = new ProfileStore(DATA_DIR);
} catch (error) {
  // A damaged profiles.json with no valid backup: never start a plant with an empty configuration.
  if (error.name === 'ProfileStoreCorruptError') lifecycle.die(EXIT.CONFIG_CORRUPT, error.message);
  throw error;
}
const history = new HistoryStore(mqttManager);
// Alert history is durable: data/alerts.jsonl (two size-capped segments), reloaded on start.
const alertJournal = new AlertHistory({ dir: process.env.MANIFOLD_DATA_DIR || path.join(__dirname, 'data') });
const alerts = new AlertEngine({ io, profiles, mqttManager, journal: alertJournal });
const outbox = new HistorianOutbox({ profiles });
const pipelines = new PipelineEngine({ mqttManager, profiles, outbox });
const recorder = new Recorder({ mqttManager, profiles, outbox });
const replayer = new Replayer({ mqttManager, recorder });
const contracts = new SchemaContracts({ mqttManager, profiles, io });
const models = new ModelEngine({ mqttManager, profiles });
const audit = new AuditLog();
const sparkplugPublisher = new SparkplugPublisher({ profiles });
const bindings = new TagBindings({ mqttManager, opcuaManager, profiles, sparkplugPublisher, outbox, pipelines });
// Southbound device drivers run in supervised child processes; the manager is
// the tag source the binding engine sees.
const devices = new DeviceManager({ profiles, io });
bindings.registerSource('device', devices);
// Payload codecs: decode CBOR / MessagePack / SenML / Protobuf / Avro on ingest.
const codecs = new PayloadCodecs({ profiles });
mqttManager.codecs = codecs;

// IoT devices over MQTT (Zigbee2MQTT, Z-Wave JS UI, Home Assistant discovery, Tasmota, Shelly,
// LoRaWAN network servers): read-only device registry per broker, a tag source for mappings.
const iot = new IotManager({ mqttManager, profiles });
// Event-loop lag: a gauge on /metrics and a warning in the log when one request blocks everything.
const eventLoop = new (require('./services/eventLoopMonitor').EventLoopMonitor)().start();
attachIotSource(profiles, { device: (b, d) => iot.rawDevice(b, d), readFilters: (b) => iot.readFilters(b) });
bindings.registerSource('iot', iot);

app.locals.services = {
  mqttManager, opcuaManager, discovery, cesmii, i3x, profiles, history, alerts,
  pipelines, recorder, replayer, contracts, models,
  outbox, audit, sparkplugPublisher, bindings, devices, codecs, iot, eventLoop
};
// Process facts for GET /api/system/status (data directory, lock, start time, readiness).
app.locals.runtime = { version: VERSION, dataDir: DATA_DIR, lock: dataLock, startedAt: new Date().toISOString(), ready: false };


// (The audit middleware is mounted ahead of auth, above.)

// Restore saved connection profiles so a server restart doesn't lose state.
// Every restore is individually try/caught: an unreachable broker must not stop
// the rest from coming back.
function restoreProfiles() {
  for (const entry of profiles.brokers()) {
    try {
      mqttManager.connectToBroker(entry.config);
      if (entry.admin) mqttManager.setBrokerAdmin(entry.config.id, entry.admin);
    } catch (error) {
      console.warn(`restore: mqtt broker ${entry.config?.host}:${entry.config?.port}: ${error.message}`);
    }
  }
  // Saved OPC UA connections are supervised: the manager keeps retrying with
  // jittered exponential backoff (1s -> 60s) until the user removes them.
  // First connects are lightly staggered so a restart doesn't open every
  // socket in the same tick.
  profiles.opcuaEndpoints().forEach((config, i) => {
    const start = () => {
      opcuaManager.connect(config, { supervise: true }).catch((error) => {
        console.warn(`restore: opcua ${config.endpointUrl}: ${error.message}`);
      });
    };
    if (i === 0) start();
    else setTimeout(start, Math.min(i * 100, 5000)).unref?.();
  });
  if (profiles.data.cesmii) {
    try {
      cesmii.configure(profiles.data.cesmii);
    } catch (error) {
      console.warn(`restore: cesmii: ${error.message}`);
    }
  }
  if (profiles.data.i3x) {
    i3x.connect(profiles.data.i3x).catch((error) => {
      console.warn(`restore: i3x ${profiles.data.i3x?.baseUrl}: ${error.message}`);
    });
  }
}
if (process.env.MANIFOLD_NO_RESTORE !== '1') {
  // History BEFORE broker reconnect: restore only refills empty rings, so a
  // fast-publishing broker that connects first would wipe out the snapshot.
  const restoredMsgs = history.restore();
  if (restoredMsgs) console.log(`history: restored ${restoredMsgs} recent message(s)`);
  restoreProfiles();
}
history.start();
alerts.start();
if (alerts.restored?.loaded) {
  console.log(
    `alerts: restored ${alerts.restored.loaded} history event(s)` +
      (alerts.restored.ended ? `, ${alerts.restored.ended} alarm(s) active at shutdown ended by restart` : '') +
      (alerts.restored.tornLines ? `, skipped ${alerts.restored.tornLines} damaged line(s)` : '')
  );
}
outbox.start();
pipelines.start();
recorder.start();
contracts.start();
models.start();
iot.start();
bindings.start();
devices.start().catch((error) => console.warn(`devices: ${error.message}`));

// Saved objects that point at a broker or historian that no longer exists cannot run. The API and
// the UI mark them "broken reference"; say so in the log too instead of failing silently later.
for (const b of scanBroken({ profiles, mqttManager })) {
  console.warn(`startup: ${b.type} "${b.name}" has a broken reference: ${b.missing.map((m) => `${m.kind} ${m.id} (${m.field})`).join(', ')}`);
}

// Engine metrics stream over the socket the client already holds — the UI
// shouldn't have to poll REST for numbers we can push.
const engineMetricsTimer = setInterval(() => {
  if (io.engine.clientsCount === 0) return;
  io.emit('engine-metrics', {
    pipelines: pipelines.getMetrics(),
    outbox: outbox.getStats(),
    bindings: bindings.getStatus(),
    sparkplug: sparkplugPublisher.getStatus(),
    contracts: contracts.getCounters()
  });
}, 2000);
engineMetricsTimer.unref?.();

app.use('/api/mqtt', mqttRoutes);
app.use('/api/opcua', opcuaRoutes);
app.use('/api/system', systemRoutes);
app.use('/api/cesmii', cesmiiRoutes);
app.use('/api/i3x', i3xRoutes);
app.use('/api/uns', unsRoutes);
app.use('/api/alerts', alertRoutes);
app.use('/api/historians', historianRoutes);
app.use('/api/pipelines', pipelineRoutes);
app.use('/api/recorder', recorderRoutes);
app.use('/api/contracts', contractRoutes);
app.use('/api/codecs', codecRoutes);
app.use('/api/trends', trendRoutes);
app.use('/api/models', modelRoutes);
app.use('/api/tags', tagRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/api/iot', iotRoutes);
app.use('/api/exports', exportRoutes);

// GET /api/whoami — lets the client discover whether auth is on and what role
// the caller holds, so the UI can render a read-only badge and disable mutation
// controls for viewers instead of letting every click 403.
app.get('/api/whoami', (req, res) => {
  res.json({
    authEnabled: AUTH_ENABLED,
    role: req.role,
    ...(req.tokenName && req.tokenName !== 'open' ? { tokenName: req.tokenName } : {})
  });
});

// GET /api/audit — recent mutating actions, newest first (admin only)
app.get('/api/audit', (req, res) => {
  if (req.role === 'viewer') return res.status(403).json({ error: 'Forbidden' });
  res.json({ events: audit.recent(Math.min(Number(req.query.limit) || 200, 500)) });
});

// GET /ready — readiness, for service managers, load balancers and container orchestrators (the
// Docker HEALTHCHECK uses it). 200 only once every store is loaded and the HTTP listener is up,
// and 503 again as soon as a shutdown starts. No token needed (like /health), and it says nothing
// about the configuration. /health is liveness: it answers whenever the process can.
app.get('/ready', (req, res) => {
  const runtime = req.app.locals.runtime;
  if (!runtime.ready) {
    return res.status(503).json({ status: runtime.stopping ? 'stopping' : 'starting' });
  }
  res.json({ status: 'ready', version: VERSION });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    mqttConnections: mqttManager.getConnections().length,
    opcuaConnections: opcuaManager.getConnections().length
  });
});

// GET /metrics — Prometheus exposition for Manifold itself. Counters only, but
// broker ids and route names are still reconnaissance: when a token is
// configured it requires one (any role; Prometheus: `authorization` bearer),
// unless MANIFOLD_METRICS_PUBLIC=1. /health stays open.
app.get('/metrics', (req, res) => {
  if (AUTH_ENABLED && process.env.MANIFOLD_METRICS_PUBLIC !== '1') {
    const header = req.headers.authorization || '';
    const { identity, throttled } = checkAuth(header.startsWith('Bearer ') ? header.slice(7) : '', req.ip);
    if (!identity) {
      audit.record({ role: 'none', ip: req.ip, method: req.method, path: '/metrics', status: throttled ? 429 : 401, outcome: throttled ? 'throttled' : 'unauthorized' });
      return res.status(throttled ? 429 : 401).json({ error: 'Unauthorized: /metrics requires a bearer token (or set MANIFOLD_METRICS_PUBLIC=1)' });
    }
  }
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.send(metricsExporter.render(app.locals.services));
});

io.use((socket, next) => {
  const ip = socket.handshake.address;
  const { identity, throttled } = checkAuth(socket.handshake.auth?.token, ip);
  if (!identity) {
    // Same throttle + audit trail as the REST path, so websocket handshakes
    // can't be used to sidestep the brute-force limiter or evade logging.
    audit.record({ role: 'none', ip, method: 'SOCKET', path: 'handshake', outcome: throttled ? 'throttled' : 'unauthorized' });
    return next(new Error(throttled ? 'Too many failed authentication attempts' : 'Unauthorized'));
  }
  socket.data.role = identity.role;
  socket.data.tokenName = identity.tokenName;
  next();
});

// Socket events that change state — read-only sockets can't fire them, and
// the ones that can are audited like their REST equivalents.
const MUTATING_EVENTS = new Set([
  'connect-mqtt', 'disconnect-mqtt', 'subscribe-topic', 'unsubscribe-topic',
  'publish-message', 'start-discovery', 'stop-discovery', 'opcua-monitor', 'opcua-unmonitor'
]);

io.on('connection', (socket) => {
  // Every handler below runs on a client's packet: a malformed one (null instead of an object, a
  // wrong type) or a rejected promise must stay with that socket, never reach the process level.
  const on = (event, handler) =>
    socket.on(event, (...args) => {
      const report = (error) => {
        app.locals.runtime.socketErrors = (app.locals.runtime.socketErrors || 0) + 1;
        try {
          socket.emit('error-message', { error: `"${event}" failed: ${error && error.message ? error.message : String(error)}` });
        } catch {
          /* socket gone */
        }
      };
      try {
        const ret = handler(...args);
        if (ret && typeof ret.then === 'function') ret.then(undefined, report);
      } catch (error) {
        report(error);
      }
    });
  socket.use((packet, next) => {
    if (!MUTATING_EVENTS.has(packet[0])) return next();
    if (socket.data.role === 'viewer') {
      socket.emit('error-message', { error: `viewer token is read-only ("${packet[0]}" denied)` });
      return; // drop the packet
    }
    // Full-fidelity audit: include a redacted copy of the event args (brokerId,
    // topic, ...) so a socket-path publish is as traceable as its REST twin.
    let summary;
    try {
      summary = packet[1] && typeof packet[1] === 'object' ? JSON.stringify(redact(packet[1])).slice(0, 400) : undefined;
    } catch {
      summary = '[unserializable]';
    }
    audit.record({
      role: socket.data.role || 'open',
      ...(socket.data.tokenName && socket.data.tokenName !== 'open' ? { tokenName: socket.data.tokenName } : {}),
      ip: socket.handshake.address,
      method: 'SOCKET',
      path: packet[0],
      ...(summary ? { body: summary } : {})
    });
    next();
  });

  // Push current state so late-joining clients hydrate immediately
  socket.emit('state-snapshot', {
    mqtt: mqttManager.getConnections(),
    opcua: opcuaManager.getConnections(),
    discovery: { scanning: discovery.isScanning(), results: discovery.getLastResults() }
  });

  on('connect-mqtt', (config, ack) => {
    try {
      const result = mqttManager.connectToBroker(config || {});
      if (typeof ack === 'function') ack({ ok: true, ...result });
    } catch (error) {
      if (typeof ack === 'function') ack({ ok: false, error: error.message });
      socket.emit('mqtt-error', { error: error.message });
    }
  });

  on('disconnect-mqtt', (brokerId) => {
    try {
      mqttManager.disconnectFromBroker(brokerId);
    } catch {
      // already gone
    }
  });

  on('subscribe-topic', ({ brokerId, topic, qos } = {}) => {
    try {
      mqttManager.subscribe(brokerId, topic, qos || 0);
    } catch (error) {
      socket.emit('subscription-error', { brokerId, topic, error: error.message });
    }
  });

  on('unsubscribe-topic', ({ brokerId, topic } = {}) => {
    try {
      mqttManager.unsubscribe(brokerId, topic);
    } catch (error) {
      socket.emit('unsubscription-error', { brokerId, topic, error: error.message });
    }
  });

  on('publish-message', ({ brokerId, topic, payload, options } = {}) => {
    mqttManager.publish(brokerId, topic, payload, options).catch((error) => {
      socket.emit('publish-error', { brokerId, topic, error: error.message });
    });
  });

  on('start-discovery', (options) => {
    discovery.startScan(options || {}).catch((error) => {
      socket.emit('discovery-error', { error: error.message });
    });
  });

  on('stop-discovery', () => discovery.stopScan());

  on('opcua-monitor', ({ connectionId, nodeId, samplingInterval } = {}) => {
    opcuaManager.monitor(connectionId, nodeId, samplingInterval).catch((error) => {
      socket.emit('opcua-error', { connectionId, nodeId, error: error.message });
    });
  });

  on('opcua-unmonitor', ({ connectionId, nodeId } = {}) => {
    opcuaManager.unmonitor(connectionId, nodeId).catch(() => {});
  });
});

// The last word on any error a route passed to next() or threw (including async rejections, see
// services/asyncRoutes.js): the request gets a 500, the process keeps serving.
app.use((err, req, res, next) => { // Express recognises error handlers by their 4-argument arity
  console.error(`[http] ${req.method} ${String(req.originalUrl || req.url).split('?')[0]} failed: ${err && err.stack ? err.stack : err}`);
  if (res.headersSent) return next(err); // Express closes the half-sent response
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    return res.status(err.status || 400).json({ error: err.type === 'entity.too.large' ? 'Request body too large' : 'Malformed JSON body' });
  }
  res.status(500).json({ error: 'Internal server error' });
});

if (serveClient) {
  app.get('*', (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

const PORT = process.env.PORT || 5000;

// ---- Shutdown and crash policy (services/lifecycle.js) -------------------------------------------
// Graceful: stop accepting (readiness 503, listener closed, idle keep-alives closed, sockets
// disconnected), then stop the engines and flush every durable store, then exit 0 — all within
// MANIFOLD_SHUTDOWN_TIMEOUT_MS (default 10 s), or exit 2. A second signal exits 2 at once.
// Fatal (uncaughtException / unhandledRejection): stop accepting, write the configuration, spill
// queued historian points and the alert journal (bounded by MANIFOLD_CRASH_FLUSH_MS), exit 1.
const stopAccepting = () => {
  app.locals.runtime.ready = false;
  app.locals.runtime.stopping = true;
  try {
    server.close(); // no new connections; requests in flight finish
    server.closeIdleConnections?.();
  } catch {
    /* not listening (yet) */
  }
  try {
    io.disconnectSockets(true);
  } catch {
    /* ignore */
  }
};
const emergencyFlush = () => {
  profiles.flush(); // synchronous, fsynced
  bindings.ledger?.save();
};
const settle = (promise) => Promise.resolve(promise).catch((error) => console.error(`[shutdown] ${error && error.message}`));
lifecycle.install({
  onStopAccepting: stopAccepting,
  emergencyFlush,
  crashFlush: async () => {
    await Promise.all([settle(outbox.spillPending()), settle(alerts.flush()), settle(recorder.close())]);
    history.snapshot({ sync: true });
    audit.close();
  },
  steps: [
    { name: 'history snapshot', run: () => { history.snapshot({ sync: true }); history.stop(); } },
    { name: 'alert journal', run: async () => { alerts.stop(); await alerts.flush(); } },
    { name: 'pipelines and recorder', run: async () => { pipelines.stop(); await recorder.close(); } },
    {
      name: 'historian outbox',
      // A short last chance to deliver, then everything still in memory goes to the spill files
      // (no network), so a historian that hangs cannot hold the shutdown hostage.
      run: async () => {
        await lifecycle.bounded(() => outbox.flush(), Math.min(3000, Math.floor(lifecycle.shutdownTimeoutMs() / 3)));
        await outbox.spillPending();
      }
    },
    { name: 'engines', run: () => { replayer.stop(); contracts.stop(); models.stop(); bindings.stop(); iot.stop(); eventLoop.stop(); } },
    { name: 'device drivers', run: () => devices.stop() }, // driver host processes: shutdown message, SIGKILL after 3 s
    { name: 'sparkplug', run: () => lifecycle.bounded(() => sparkplugPublisher.stop(), 2000) }, // clean NDEATHs, not broker-side wills
    { name: 'historian pools', run: () => lifecycle.bounded(() => require('./services/historians').closePools(), 2000) },
    { name: 'audit log', run: () => audit.close() },
    { name: 'mqtt', run: () => mqttManager.shutdown() },
    { name: 'opc ua', run: () => lifecycle.bounded(() => opcuaManager.shutdown(), 3000) },
    { name: 'configuration', run: () => emergencyFlush() },
    { name: 'connections', run: () => server.closeAllConnections?.() }
  ]
});

// Listen errors (port taken, permission denied, wrong address): one line saying what to do, a distinct exit code.
server.on('error', (error) => {
  if (server.listening) {
    console.error(`[http] server error: ${error && error.message}`);
    return;
  }
  const { code, message } = lifecycle.describeListenError(error, { host: HOST, port: PORT });
  lifecycle.die(code, message);
});

// Fail closed: with no auth token configured the control plane binds loopback
// only, so an accidentally-open instance is reachable solely from its own host.
// Exposing an unauthenticated instance beyond localhost is a deliberate act:
// set MANIFOLD_HOST=0.0.0.0 explicitly (and you'll be warned). With auth on, the
// default is all interfaces. (HOST is computed with the auth settings above.)
server.listen(PORT, HOST, () => {
  app.locals.runtime.ready = true;
  const shown = server.address() && typeof server.address() === 'object' ? server.address().port : PORT;
  console.log(`Manifold ${VERSION} listening on ${HOST}:${shown} (data directory ${DATA_DIR}, pid ${process.pid})`);
  if (require('./services/egressGuard').ALLOW_PRIVATE) {
    console.warn(
      'WARNING: MANIFOLD_ALLOW_PRIVATE_TARGETS is set — the network scanner and outbound ' +
        'clients may reach RFC1918/LAN addresses. This is safe on a trusted on-prem ' +
        'network but turns an internet-exposed instance into an SSRF/scan pivot. ' +
        '(Loopback and cloud metadata stay blocked.)'
    );
  }
  const proxyInfo = outboundProxy.describe();
  if (proxyInfo.enabled) {
    console.log(
      `[proxy] outbound proxy ${proxyInfo.url} (${proxyInfo.source}): connections to public addresses go through it ` +
        `(MQTT brokers, historians, webhooks and API requests, URL devices). ` +
        `Direct as before: loopback, private and link-local addresses${proxyInfo.noProxy.length ? `, the no-proxy list (${proxyInfo.noProxy.join(', ')})` : ''}, ` +
        `OPC UA, fieldbus TCP (Modbus, S7, EtherNet/IP), UDP (SNMP, BACnet/IP, CoAP) and network scans.`
    );
    if (opcuaManager.getConnections().length || profiles.opcuaEndpoints().length) {
      console.warn('[proxy] OPC UA connections do not use the outbound proxy: an OPC UA server that is only reachable through the proxy will not connect.');
    }
  } else if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    console.log('[proxy] HTTPS_PROXY / HTTP_PROXY is set in the environment but Manifold does not read it; set MANIFOLD_PROXY to send outbound connections through a proxy.');
  }
  if (require('./services/egressGuard').ALLOW_LOOPBACK_DEVICES) {
    console.warn(
      'WARNING: MANIFOLD_ALLOW_LOOPBACK_DEVICES is set — device-driver targets (PLC/simulator hosts) ' +
        'may be 127.0.0.0/8 or ::1. Intended for local simulators; leave unset in production. ' +
        '(Cloud-metadata ranges stay blocked.)'
    );
  }
  if (!AUTH_ENABLED) {
    if (LOOPBACK_BIND) {
      // First run: the UI works on this machine only. Say exactly how to open it to the network.
      console.warn(
        [
          '',
          '================================================================================',
          ` NO ACCESS TOKEN IS SET: Manifold answers on THIS MACHINE ONLY (http://localhost:${shown}).`,
          ' Other computers cannot reach it until you set a token. To allow network access:',
          '   1. Generate a token:  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
          '   2. Put it in the environment as MANIFOLD_AUTH_TOKEN=<token>',
          '      (service installs: /etc/manifold/manifold.env on Linux, manifold.env next to the app',
          '       elsewhere; Docker: MANIFOLD_AUTH_TOKEN in the .env file next to compose.yml)',
          '   3. Restart Manifold. It then listens on all interfaces and asks for the token.',
          ' bin/manifold --print-token-help prints these steps again.',
          '================================================================================',
          ''
        ].join('\n')
      );
    } else {
      console.warn(
        `WARNING: MANIFOLD_AUTH_TOKEN is not set but the server is bound to ${HOST} — the API and ` +
          'socket are UNAUTHENTICATED and reachable off-host. Anyone who can reach this port ' +
          'can publish to brokers and start network scans. Set MANIFOLD_AUTH_TOKEN NOW.'
      );
    }
  }
});

module.exports = { app, server, io };
