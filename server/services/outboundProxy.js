'use strict';

/**
 * Outbound proxy: reach public targets through an HTTP proxy with CONNECT.
 *
 * On a plant network the internet is often reachable only through a proxy. With MANIFOLD_PROXY set,
 * every TCP connection Manifold opens to a PUBLIC target that can be tunnelled goes through it:
 * MQTT brokers (mqtt, mqtts, ws, wss), historians (HTTP and PostgreSQL/TimescaleDB), alert webhooks
 * and the other guardedFetch users (i3X, CESMII, broker admin APIs), and the URL devices
 * (HTTP/JSON, MTConnect, Matter server, Z-Wave JS). OPC UA, raw fieldbus TCP and UDP stay direct.
 *
 * Settings (environment, read once at start; a malformed value stops the start):
 *   MANIFOLD_PROXY      http://[user[:password]@]host[:port] or https://... (TLS to the proxy).
 *                       Basic authentication only. socks:// is not supported.
 *   MANIFOLD_NO_PROXY   comma or space separated targets that always go direct: a host name
 *                       (also matches its subdomains), .suffix or *.suffix, an IP address,
 *                       an IPv4 CIDR block.
 *   MANIFOLD_PROXY_CA   path of a PEM file with the CA of an https:// proxy (added to the system roots).
 * HTTPS_PROXY / HTTP_PROXY / NO_PROXY are deliberately NOT read: see docs/wiki/Operations.md.
 *
 * What never goes through the proxy: loopback, private (RFC1918, ULA), link-local and every other
 * non-public address, "localhost", and the no-proxy list. Those connect directly, exactly as without
 * a proxy, through the same connect-time checks.
 *
 * The proxy is not a way around the egress policy. route() takes the caller's address check and
 * applies it to a literal address and to every address a name resolves to BEFORE the proxy is
 * contacted; cloud-metadata names are refused outright. Only a name that does not resolve locally
 * (the usual case behind a proxy) is handed to the proxy unresolved: the proxy's DNS is trusted for
 * that name (see SECURITY.md).
 *
 * The proxy password is a secret: it lives in a non-enumerable property of the parsed
 * configuration, is written only into the Proxy-Authorization header of a CONNECT request, and
 * never appears in describe(), in an error message or in a log line.
 */

const dns = require('dns');
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const { Duplex } = require('stream');
const egressGuard = require('./egressGuard');

const DEFAULT_TUNNEL_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_HEAD_BYTES = 16 * 1024;

class ProxyConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProxyConfigError';
    this.code = 'PROXY_CONFIG';
  }
}

/**
 * A failure of the proxy hop (not of the target). `code` is one of PROXY_UNREACHABLE,
 * PROXY_TIMEOUT, PROXY_REFUSED (with `status`), PROXY_CLOSED, PROXY_PROTOCOL, PROXY_TLS,
 * PROXY_TUNNEL_CLOSED. The message names the proxy and the target, never the credentials.
 */
class ProxyError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'ProxyError';
    this.code = code;
    this.hop = 'proxy';
    Object.assign(this, extra || {});
  }
}

const hasControl = (s) => {
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
};
const bracket = (host) => (net.isIPv6(host) ? `[${host}]` : host);
const hostPort = (host, port) => `${bracket(host)}:${port}`;
const cleanHost = (host) => String(host ?? '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();

// ---- configuration -------------------------------------------------------------

function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

/** One no-proxy entry -> { raw, match(host) }. Throws ProxyConfigError for an entry that cannot be read. */
function parseNoProxyEntry(raw) {
  const entry = raw.toLowerCase();
  const cidr = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(entry);
  if (cidr) {
    const prefix = Number(cidr[2]);
    if (!net.isIPv4(cidr[1]) || prefix > 32) throw new ProxyConfigError(`MANIFOLD_NO_PROXY: "${raw}" is not an IPv4 CIDR block`);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const base = ipv4ToInt(cidr[1]) & mask;
    return { raw, match: (host) => net.isIPv4(host) && (ipv4ToInt(host) & mask) >>> 0 === base >>> 0 };
  }
  const literal = entry.replace(/^\[|\]$/g, '');
  if (net.isIP(literal)) return { raw, match: (host) => host === literal };
  const suffixOnly = entry.startsWith('*.') || entry.startsWith('.');
  const name = entry.replace(/^\*?\./, '');
  if (!/^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/.test(name)) {
    throw new ProxyConfigError(`MANIFOLD_NO_PROXY: "${raw}" is not a host name, .suffix, IP address or IPv4 CIDR block`);
  }
  return { raw, match: (host) => (!suffixOnly && host === name) || host.endsWith(`.${name}`) };
}

function parseNoProxy(text) {
  return String(text || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(parseNoProxyEntry);
}

/**
 * Read the proxy settings from an environment object. Returns null when MANIFOLD_PROXY is unset
 * or empty. Throws ProxyConfigError (one line, no secret in it) for anything malformed.
 * `readFile` is a seam for MANIFOLD_PROXY_CA.
 */
function parseProxyEnv(env = process.env, { readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const raw = String(env.MANIFOLD_PROXY ?? '').trim();
  // The no-proxy list is validated even without a proxy: a typo there must not wait for the day the proxy is added.
  const noProxy = parseNoProxy(env.MANIFOLD_NO_PROXY);
  if (!raw) return null;
  // Never echo the value: it may carry the password.
  const bad = (why) => new ProxyConfigError(`MANIFOLD_PROXY is not a usable proxy address: ${why}. Expected http://[user:password@]host[:port] or https://...`);
  if (hasControl(raw) || /\s/.test(raw)) throw bad('it contains spaces or control characters');
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  if (!scheme) throw bad('the scheme is missing');
  const protocol = scheme[1].toLowerCase();
  if (/^socks/.test(protocol)) throw bad('SOCKS proxies are not supported, only HTTP proxies with CONNECT (http:// or https://)');
  if (protocol !== 'http' && protocol !== 'https') throw bad(`the scheme "${protocol}" is not supported (use http:// or https://)`);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw bad('it cannot be parsed as a URL');
  }
  const host = cleanHost(u.hostname);
  if (!host) throw bad('the host is missing');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw bad('it must not have a path, query or fragment');
  const port = u.port ? Number(u.port) : protocol === 'https' ? 443 : 80;
  let username;
  let password;
  try {
    username = decodeURIComponent(u.username);
    password = decodeURIComponent(u.password);
  } catch {
    throw bad('the user or password is not valid percent-encoding');
  }
  if (!username && password) throw bad('a password needs a user name');
  if (hasControl(username) || hasControl(password)) throw bad('the user or password contains control characters');
  let ca;
  const caPath = String(env.MANIFOLD_PROXY_CA ?? '').trim();
  if (caPath) {
    if (protocol !== 'https') throw new ProxyConfigError('MANIFOLD_PROXY_CA is only used with an https:// proxy');
    try {
      ca = readFile(caPath);
    } catch (e) {
      throw new ProxyConfigError(`MANIFOLD_PROXY_CA: cannot read ${caPath} (${e.code || e.message})`);
    }
    if (!/-----BEGIN CERTIFICATE-----/.test(String(ca))) throw new ProxyConfigError(`MANIFOLD_PROXY_CA: ${caPath} holds no PEM certificate`);
  }
  const config = {
    scheme: protocol,
    host,
    port,
    hostPort: hostPort(host, port),
    username: username || null,
    hasPassword: Boolean(password),
    display: `${protocol}://${username ? `${encodeURIComponent(username)}${password ? ':***' : ''}@` : ''}${hostPort(host, port)}`,
    noProxy: noProxy.map((e) => e.raw),
    source: 'MANIFOLD_PROXY'
  };
  // Secrets and functions stay out of JSON, console.log and object spreads.
  Object.defineProperties(config, {
    authorization: { enumerable: false, value: username ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}` : null },
    ca: { enumerable: false, value: ca },
    noProxyMatch: { enumerable: false, value: (h) => noProxy.some((e) => e.match(h)) }
  });
  return Object.freeze(config);
}

// ---- routing -------------------------------------------------------------------

const KINDS_PROXIED = [
  'MQTT brokers (mqtt, mqtts, ws, wss)',
  'Historians: InfluxDB, Timebase, TimescaleDB/PostgreSQL',
  'Alert webhooks',
  'i3X, CESMII and broker admin API requests',
  'URL devices: HTTP/JSON, MTConnect, Matter server, Z-Wave JS'
];
const KINDS_DIRECT = [
  { kind: 'OPC UA', reason: 'the OPC UA client library opens its own socket and cannot be given a tunnel' },
  { kind: 'Modbus TCP, S7, EtherNet/IP', reason: 'fieldbus devices are on the plant network' },
  { kind: 'SNMP, BACnet/IP, CoAP', reason: 'UDP cannot go through an HTTP proxy' },
  { kind: 'Network discovery scans', reason: 'scans address the local network' },
  { kind: 'Loopback, private and link-local addresses, and the no-proxy list', reason: 'always direct, with the same checks as without a proxy' }
];

/**
 * A router decides, per target host, whether a connection goes direct or through the proxy.
 * `classify` (address -> 'public' | anything else) and `lookup` (dns.promises.lookup compatible)
 * are seams: the tests run on loopback and need to present a local target as public. Production
 * code never passes them, so the real address classes always apply.
 */
function createRouter({ config = null, classify = egressGuard.classifyAddress, lookup = (h, o) => dns.promises.lookup(h, o) } = {}) {
  const enabled = Boolean(config);
  const bypass = (host) => {
    const h = cleanHost(host);
    return !enabled || !h || h === 'localhost' || h.endsWith('.localhost') || config.noProxyMatch(h);
  };
  /**
   * @param {string} host name or literal address
   * @param {{ check?: (address: string) => void }} [o] the caller's address policy: throws for a
   *   refused address. Applied to a literal and to every address a name resolves to.
   * @returns {Promise<{ via: 'direct'|'proxy', reason: string, addresses?: string[] }>}
   */
  async function route(host, { check } = {}) {
    const h = cleanHost(host);
    if (!enabled) return { via: 'direct', reason: 'no proxy configured' };
    // Refused before anything else, and before the proxy could be asked to resolve it.
    if (egressGuard.isMetadataName(h)) throw new egressGuard.EgressBlockedError(h, egressGuard.LINK_LOCAL_REASON);
    if (net.isIP(h)) {
      if (check) check(h);
      if (egressGuard.isLinkLocalOrMetadata(h)) throw new egressGuard.EgressBlockedError(h, egressGuard.LINK_LOCAL_REASON);
      if (bypass(h)) return { via: 'direct', reason: 'no-proxy list' };
      return classify(h) === 'public' ? { via: 'proxy', reason: 'public address' } : { via: 'direct', reason: 'not a public address' };
    }
    if (bypass(h)) return { via: 'direct', reason: h === 'localhost' || h.endsWith('.localhost') ? 'localhost' : 'no-proxy list' };
    let records;
    try {
      records = (await lookup(h, { all: true })) || [];
    } catch {
      records = [];
    }
    if (!records.length) return { via: 'proxy', reason: 'name does not resolve locally; the proxy resolves it' };
    const addresses = records.map((r) => r.address);
    for (const a of addresses) {
      if (check) check(a);
      if (egressGuard.isLinkLocalOrMetadata(a)) throw new egressGuard.EgressBlockedError(`${h} (${a})`, egressGuard.LINK_LOCAL_REASON);
    }
    if (addresses.some((a) => config.noProxyMatch(a))) return { via: 'direct', reason: 'no-proxy list', addresses };
    if (addresses.every((a) => classify(a) === 'public')) return { via: 'proxy', reason: 'public address', addresses };
    return { via: 'direct', reason: 'not a public address', addresses };
  }
  return { enabled, config, bypass, route };
}

let cachedEnvConfig;
/** The configuration from process.env, parsed once. Throws ProxyConfigError when malformed. */
function envConfig() {
  if (cachedEnvConfig === undefined) cachedEnvConfig = parseProxyEnv(process.env);
  return cachedEnvConfig;
}

let activeRouter = null;
/** The process-wide router (from the environment). */
function router() {
  if (!activeRouter) activeRouter = createRouter({ config: envConfig() });
  return activeRouter;
}
/** Tests only: install a router (or null to go back to the environment). Not reachable from configuration. */
function _setRouterForTests(r) {
  activeRouter = r || null;
  if (!r) cachedEnvConfig = undefined;
}

/** What GET /api/system/status and the start-up log show. Holds no secret. */
function describe(r = router()) {
  if (!r.enabled) return { enabled: false };
  const c = r.config;
  return {
    enabled: true,
    proxy: c.hostPort,
    scheme: c.scheme,
    url: c.display,
    authentication: c.username ? 'basic' : 'none',
    noProxy: [...c.noProxy],
    source: c.source,
    proxied: [...KINDS_PROXIED],
    direct: KINDS_DIRECT.map((d) => ({ ...d }))
  };
}

// ---- the tunnel ----------------------------------------------------------------

const statusText = (s) => String(s || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 80);

/**
 * Open a CONNECT tunnel to host:port through the proxy. Resolves with the socket to the proxy
 * (net.Socket, or tls.TLSSocket for an https:// proxy), paused, positioned at the first byte from
 * the target. Rejects with a ProxyError naming the proxy and the target. The socket is destroyed on
 * every failure, on timeout and when `signal` aborts: nothing is left open.
 */
function openTunnel(config, { host, port, timeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS, signal } = {}) {
  const target = hostPort(cleanHost(host), port);
  const proxy = config.hostPort;
  return new Promise((resolve, reject) => {
    let settled = false;
    let sock = null;
    let head = Buffer.alloc(0);
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (sock) {
        sock.removeListener('readable', onReadable);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
        sock.removeListener('end', onClose);
      }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (sock) {
        sock.on('error', () => {});
        sock.destroy();
      }
      reject(err);
    };
    const onAbort = () => fail(new ProxyError('PROXY_ABORTED', `the tunnel to ${target} through proxy ${proxy} was cancelled`, { proxy, target }));
    const onError = (e) => {
      const code = e && e.code ? String(e.code) : '';
      if (config.scheme === 'https' && /^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|ERR_TLS|ERR_SSL|EPROTO|HOSTNAME_MISMATCH)/.test(code)) {
        return fail(new ProxyError('PROXY_TLS', `proxy ${proxy}: the TLS connection to the proxy itself failed (${code}); for a proxy with a private CA set MANIFOLD_PROXY_CA`, { proxy, target, cause: e }));
      }
      fail(new ProxyError('PROXY_UNREACHABLE', `proxy ${proxy} is unreachable (${code || statusText(e && e.message) || 'connection failed'}); no tunnel to ${target}`, { proxy, target, cause: e }));
    };
    const onClose = () => fail(new ProxyError('PROXY_CLOSED', `proxy ${proxy} closed the connection before the tunnel to ${target} was open`, { proxy, target }));
    const onReadable = () => {
      let chunk;
      while (!settled && (chunk = sock.read()) !== null) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) {
          if (head.length > MAX_RESPONSE_HEAD_BYTES) fail(new ProxyError('PROXY_PROTOCOL', `proxy ${proxy} sent an oversized answer to the tunnel request for ${target}`, { proxy, target }));
          continue;
        }
        const line = head.subarray(0, Math.min(end, 200)).toString('latin1').split('\r\n')[0];
        const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(line);
        if (!m) return fail(new ProxyError('PROXY_PROTOCOL', `proxy ${proxy} did not answer the tunnel request for ${target} with HTTP (is it an HTTP proxy?)`, { proxy, target }));
        const status = Number(m[1]);
        if (status < 200 || status > 299) {
          const hint = status === 407 ? ' (check the user and password in MANIFOLD_PROXY)' : status === 403 ? ' (the proxy does not allow this destination or port)' : '';
          return fail(new ProxyError('PROXY_REFUSED', `proxy ${proxy} refused the tunnel to ${target}: ${status} ${statusText(m[2])}`.trim() + hint, { proxy, target, status }));
        }
        settled = true;
        cleanup();
        const rest = head.subarray(end + 4);
        if (rest.length) sock.unshift(rest);
        sock.setTimeout(0);
        return resolve(sock);
      }
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => fail(new ProxyError('PROXY_TIMEOUT', `proxy ${proxy} did not open the tunnel to ${target} within ${timeoutMs} ms`, { proxy, target })), timeoutMs);
    if (timer.unref) timer.unref();
    const request = () => {
      const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`, 'Proxy-Connection: Keep-Alive'];
      if (config.authorization) lines.push(`Proxy-Authorization: ${config.authorization}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    };
    try {
      sock =
        config.scheme === 'https'
          ? tls.connect({ host: config.host, port: config.port, servername: net.isIP(config.host) ? undefined : config.host, ca: config.ca ? [...tls.rootCertificates, config.ca] : undefined, ALPNProtocols: ['http/1.1'] })
          : net.connect({ host: config.host, port: config.port });
    } catch (e) {
      return onError(e);
    }
    sock.setNoDelay(true);
    sock.once(config.scheme === 'https' ? 'secureConnect' : 'connect', request);
    sock.on('readable', onReadable);
    sock.on('error', onError);
    sock.on('close', onClose);
    sock.on('end', onClose);
  });
}

/** TLS to the target inside an open tunnel; resolves after the handshake (certificate verified per `options`). */
function tlsOverTunnel(raw, { host, config, ...options }) {
  const target = cleanHost(host);
  return new Promise((resolve, reject) => {
    let done = false;
    const sock = tls.connect({ ...options, socket: raw, servername: options.servername !== undefined ? options.servername : net.isIP(target) ? undefined : target });
    const fail = (err) => {
      if (done) return;
      done = true;
      sock.on('error', () => {});
      sock.destroy();
      raw.destroy();
      reject(err);
    };
    sock.once('secureConnect', () => {
      if (done) return;
      done = true;
      sock.removeListener('close', onClose);
      sock.removeListener('error', onError);
      resolve(sock);
    });
    const dropped = (cause) => new ProxyError('PROXY_TUNNEL_CLOSED', `the connection to ${target} through proxy ${config.hostPort} was closed during the TLS handshake`, { proxy: config.hostPort, target, cause });
    const onClose = () => fail(dropped());
    // A certificate error is the target's, not the proxy's: passed on unchanged. A tunnel that
    // goes away under the handshake is reported as that.
    const onError = (err) => fail(err && (err.code === 'ECONNRESET' || err.code === 'EPIPE') ? dropped(err) : err);
    sock.once('error', onError);
    sock.once('close', onClose);
  });
}

/**
 * Open a connected socket to host:port, through the proxy or direct as the router decides.
 * `tls` (tls.connect options: ca, cert, key, rejectUnauthorized, ...) makes it a TLS connection
 * to the target, end to end, with the target's name as server name. `lookup` is the connect-time
 * lookup of a direct connection; `check` is the caller's address policy (see route()).
 * Resolves { socket, via, proxy } once connected (after the TLS handshake when `tls` is given).
 */
async function connect({ router: r = router(), host, port, tls: tlsOptions = null, lookup, check, timeoutMs, signal }) {
  const h = cleanHost(host);
  const decision = await r.route(h, { check });
  if (signal && signal.aborted) throw new ProxyError('PROXY_ABORTED', `the connection to ${hostPort(h, port)} was cancelled`);
  if (decision.via === 'proxy') {
    const raw = await openTunnel(r.config, { host: h, port, timeoutMs, signal });
    if (!tlsOptions) return { socket: raw, via: 'proxy', proxy: r.config.hostPort };
    const onAbort = () => raw.destroy();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      const socket = await tlsOverTunnel(raw, { ...tlsOptions, host: h, config: r.config });
      return { socket, via: 'proxy', proxy: r.config.hostPort };
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const socket = tlsOptions
      ? tls.connect({ ...tlsOptions, host: h, port, lookup, servername: tlsOptions.servername !== undefined ? tlsOptions.servername : net.isIP(h) ? undefined : h })
      : net.connect({ host: h, port, lookup });
    const onAbort = () => fail(new Error(`the connection to ${hostPort(h, port)} was cancelled`));
    const fail = (err) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.on('error', () => {});
      socket.destroy();
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', fail);
    socket.once(tlsOptions ? 'secureConnect' : 'connect', () => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      socket.removeListener('error', fail);
      resolve({ socket, via: 'direct', proxy: null });
    });
  });
}

/**
 * A Duplex that exists before its connection does, for libraries that want a stream at once
 * (mqtt.js customStream, the pg `stream` option). `open(signal)` resolves { socket, via, proxy };
 * writes wait for it. A failed open destroys the stream with that error, so the library's ordinary
 * error and reconnect handling applies. Destroying the stream cancels a pending open and destroys
 * the socket: no connection outlives it.
 */
class TunnelStream extends Duplex {
  constructor({ open, autoConnect = true, target = '' }) {
    super({ allowHalfOpen: false });
    this._open = open;
    this._abort = new AbortController();
    this._inner = null;
    this._started = false;
    this._sawData = false;
    this._pendingConstruct = null;
    this._target = target;
    this.via = null;
    this.proxy = null;
    this.connecting = true;
    if (autoConnect) this.connect();
  }

  _construct(callback) {
    this._pendingConstruct = callback;
    if (this._started) this._start();
  }

  /** net.Socket compatible: pg calls connect(port, host). The target was fixed at construction. */
  connect() {
    if (this._started) return this;
    this._started = true;
    if (this._pendingConstruct) this._start();
    return this;
  }

  _start() {
    const callback = this._pendingConstruct;
    this._pendingConstruct = null;
    Promise.resolve()
      .then(() => this._open(this._abort.signal))
      .then(
        ({ socket, via, proxy }) => {
          if (this.destroyed) {
            socket.on('error', () => {});
            socket.destroy();
            return callback();
          }
          this._inner = socket;
          this.via = via;
          this.proxy = proxy;
          this.connecting = false;
          socket.on('data', (chunk) => {
            this._sawData = true;
            if (!this.push(chunk)) socket.pause();
          });
          socket.on('end', () => this.push(null));
          // A tunnel that goes away before the target said anything is reported as that, not as a bare EPIPE.
          const dropped = (cause) =>
            new ProxyError('PROXY_TUNNEL_CLOSED', `the connection to ${this._target || 'the target'} through proxy ${proxy} was closed before the target answered`, { proxy, target: this._target, cause });
          const early = () => via === 'proxy' && !this._sawData;
          this._hopError = (err) => (early() && err && (err.code === 'ECONNRESET' || err.code === 'EPIPE') ? dropped(err) : err);
          socket.on('error', (err) => this.destroy(this._hopError(err)));
          socket.on('close', () => {
            if (this.destroyed) return;
            this.destroy(early() ? dropped() : undefined);
          });
          callback();
          this.emit('connect');
          if (socket.encrypted) this.emit('secureConnect');
        },
        // Cancelled by destroy(): not an error of its own.
        (err) => callback(this._abort.signal.aborted ? undefined : err)
      );
  }

  // A stream waits for its construction before it runs _destroy, so a pending open is cancelled here.
  destroy(err) {
    if (!this._inner) this._abort.abort();
    return super.destroy(err);
  }

  _read() {
    if (this._inner) this._inner.resume();
  }

  _write(chunk, encoding, callback) {
    this._inner.write(chunk, encoding, (err) => callback(err ? this._hopError(err) : err));
  }

  _final(callback) {
    if (this._inner && !this._inner.destroyed) this._inner.end(callback);
    else callback();
  }

  _destroy(err, callback) {
    this._abort.abort();
    if (this._inner) {
      this._inner.on('error', () => {});
      this._inner.destroy();
    }
    // Without an error of its own, 'close' waits one turn: when a TLS layer on top of this stream
    // (pg's sslmode) fails and tears it down, the TLS error must reach the library before the close.
    if (err) callback(err);
    else setImmediate(callback);
  }

  // The parts of net.Socket / tls.TLSSocket the libraries touch.
  setNoDelay(...a) {
    if (this._inner && this._inner.setNoDelay) this._inner.setNoDelay(...a);
    return this;
  }
  setKeepAlive(...a) {
    if (this._inner && this._inner.setKeepAlive) this._inner.setKeepAlive(...a);
    return this;
  }
  setTimeout() {
    return this;
  }
  ref() {
    if (this._inner && this._inner.ref) this._inner.ref();
    return this;
  }
  unref() {
    if (this._inner && this._inner.unref) this._inner.unref();
    return this;
  }
  getPeerCertificate(...a) {
    return this._inner && this._inner.getPeerCertificate ? this._inner.getPeerCertificate(...a) : undefined;
  }
  get encrypted() {
    return Boolean(this._inner && this._inner.encrypted);
  }
  get authorized() {
    return Boolean(this._inner && this._inner.authorized);
  }
}

/** The ProxyError in an error or its cause chain (fetch wraps the real reason), or null. */
function proxyErrorOf(error) {
  for (let e = error, depth = 0; e && depth < 6; e = e.cause, depth++) {
    if (e instanceof ProxyError || (e && e.name === 'ProxyError')) return e;
  }
  return null;
}

/**
 * An undici `connect` function: proxied targets get a tunnel (and TLS to the target inside it),
 * everything else goes to `direct`, the connector the caller used before (with its pinning lookup).
 * `check` is the caller's address policy; `tls` are extra tls.connect options for the target.
 */
function undiciConnector({ router: r = router(), direct, check, tls: tlsOptions = {}, timeoutMs }) {
  return function connectThroughProxy(opts, callback) {
    const host = cleanHost(opts.hostname);
    const secure = opts.protocol === 'https:';
    const port = Number(opts.port) || (secure ? 443 : 80);
    r.route(host, { check }).then(
      (decision) => {
        if (decision.via !== 'proxy') return direct(opts, callback);
        openTunnel(r.config, { host, port, timeoutMs })
          .then((raw) => (secure ? tlsOverTunnel(raw, { ...tlsOptions, host, config: r.config, servername: opts.servername || undefined, ALPNProtocols: ['http/1.1'] }) : raw))
          .then((socket) => callback(null, socket), (err) => callback(err));
      },
      (err) => callback(err)
    );
  };
}

module.exports = {
  parseProxyEnv,
  parseNoProxy,
  createRouter,
  router,
  envConfig,
  describe,
  openTunnel,
  tlsOverTunnel,
  connect,
  undiciConnector,
  TunnelStream,
  ProxyError,
  ProxyConfigError,
  proxyErrorOf,
  hostPort,
  KINDS_PROXIED,
  KINDS_DIRECT,
  DEFAULT_TUNNEL_TIMEOUT_MS,
  _setRouterForTests
};
