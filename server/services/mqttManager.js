const mqtt = require('mqtt');
const net = require('net');
const egressGuard = require('./egressGuard');
const outboundProxy = require('./outboundProxy');
const { EventEmitter } = require('events');
const { randomUUID: uuidv4 } = require('crypto');
const SparkplugDecoder = require('./sparkplugDecoder');
const SparkplugRegistry = require('./sparkplugRegistry');
const TopicStore = require('./topicStore');
const TopicTrie = require('./topicTrie');
const brokerAdmin = require('./brokerAdmin');
const { lintTrie } = require('./unsLint');
const { BrokerCanary, validateCanaryConfig, normalizeCanaryConfig } = require('./brokerCanary');
const { assess: assessPosture } = require('./brokerPosture');
const { stripUrlCredentials } = require('./secrets');

const STATS_INTERVAL_MS = 2000;
const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;

// Memory-safe model for brokers with up to millions of topics: keep only a
// latest-value record per topic (O(topics), small constant) plus a bounded
// global ring of recent messages for the detail view — never an unbounded
// history per topic. Socket forwarding is batched so the initial retained
// burst of a huge broker doesn't emit millions of individual events.
const MAX_TOPICS = 2_000_000; // per-broker topic cap (guards server memory)
// Managed/public brokers commonly refuse a bare '#' (and often '+/#') by ACL while granting deeper
// wildcards. When the intake root wildcard is refused outright, walk to the nearest root-equivalent instead
// of sitting connected and ingesting nothing. '+/+/#' misses only single-level topics.
const WILDCARD_FALLBACKS = { '#': '+/#', '+/#': '+/+/#' };
const DROP_HISTORY = 20; // unexpected session drops kept per broker (client-id collision / reconnect storm signal)
const SESSION_TAKEN_OVER = 142; // MQTT 5 DISCONNECT reason code
const GLOBAL_RECENT = 5000; // recent messages kept across all topics, per broker
// Trim the ring in amortized chunks: splice(0, 1) on every push past the cap
// memmoves ~5000 slots per forwarded message and dominated the flush.
const RING_TRIM_AT = GLOBAL_RECENT + (GLOBAL_RECENT >> 2);
const FLUSH_MS = 100; // coalesce + forward on this cadence
const FORWARD_CAP = 5000; // max topics forwarded per flush (sample beyond this)
// MQTT 5 property side map: one entry per topic whose latest publish carried
// surfaced properties. Bounded so a v5 broker with millions of propertied
// topics cannot grow it past the store's own footprint; new topics past the
// cap are counted (metrics.droppedProps), existing entries keep updating.
const MAX_MSG_PROPS = Number(process.env.MANIFOLD_MAX_MSG_PROPS) || 200_000;
// publish-success is a UI log line, not a delivery receipt (publish() resolves
// for that): leading edge immediately, then at most one summary per window.
const PUBLISH_SUMMARY_MS = 1000;
// Subscribe failures other than a SUBACK refusal (timeouts, a busy client)
// are retried with exponential backoff, a bounded number of times.
const SUBSCRIBE_RETRIES = 3;
const SUBSCRIBE_RETRY_BASE_MS = 1000;
// Idle-topic eviction: frees store slots of topics silent for longer than the
// TTL. Off by default (0); the sweep is incremental (SWEEP_SLOTS per tick) and
// runs on its own timer, never on the message path.
const TOPIC_IDLE_TTL_MS = Number(process.env.MANIFOLD_TOPIC_IDLE_TTL_MS) || 0;
const SWEEP_MS = 60_000;
const SWEEP_SLOTS = 100_000;

const PROTOCOLS = ['mqtt', 'mqtts', 'ws', 'wss'];

// True when `text` could be a JSON document: its first non-whitespace char is
// one that can start a JSON value ({ [ " - digit t f n). Anything else is
// guaranteed to make JSON.parse throw.
function mayBeJson(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    return c === 123 || c === 91 || c === 34 || c === 45 || (c >= 48 && c <= 57) || c === 116 || c === 102 || c === 110;
  }
  return false; // empty / whitespace-only: JSON.parse throws
}

// TVQ envelope ({ v, t, q }, as written by Manifold's own `envelope` transform
// and tag bindings): returns { t, q } with whichever of source timestamp (ms)
// and quality are valid, or null when the payload is not an envelope. At most
// three keys, `v` required, so ordinary JSON objects that merely contain a `v`
// are not mistaken for one.
function tvqOf(p) {
  if (p === null || typeof p !== 'object' || Array.isArray(p) || !('v' in p)) return null;
  let keys = 0;
  for (const k in p) {
    if (++keys > 3 || (k !== 'v' && k !== 't' && k !== 'q')) return null;
  }
  let t;
  if (typeof p.t === 'number' && Number.isFinite(p.t) && p.t > 0) t = p.t;
  else if (typeof p.t === 'string') {
    const ms = Date.parse(p.t);
    if (Number.isFinite(ms)) t = ms;
  }
  const q = typeof p.q === 'number' && Number.isFinite(p.q) && p.q >= 0 ? p.q : undefined;
  if (t === undefined && q === undefined) return null;
  return { t, q };
}

// Sparkplug metric quality: the `Quality` property (Ignition and most edge
// stacks; OPC-style 0-255 codes) when declared, else undefined.
function sparkplugQuality(props) {
  if (!props) return undefined;
  const raw = props.Quality ?? props.quality;
  if (raw === undefined || raw === null) return undefined;
  const q = Number(raw);
  return Number.isFinite(q) ? q : undefined;
}

// The MQTT 5 per-message properties worth surfacing to the explorer. Returns
// null when none are present so the caller attaches nothing (and the topic's
// stale entry is cleared instead).
function pickPacketProperties(p) {
  const out = {};
  if (p.userProperties) out.userProperties = p.userProperties;
  if (p.contentType) out.contentType = p.contentType;
  if (p.responseTopic) out.responseTopic = p.responseTopic;
  if (p.correlationData !== undefined) {
    out.correlationData = Buffer.isBuffer(p.correlationData)
      ? p.correlationData.toString('base64')
      : String(p.correlationData);
  }
  return Object.keys(out).length ? out : null;
}

class MqttManager extends EventEmitter {
  constructor(io) {
    super();
    this.io = io;
    this.connections = new Map(); // brokerId -> connection info
    this.clients = new Map(); // brokerId -> mqtt client
    this.stores = new Map(); // brokerId -> TopicStore (memory-lean struct-of-arrays)
    this.sparkplug = new Map(); // brokerId -> SparkplugRegistry (device topology)
    this.admin = new Map(); // brokerId -> broker admin API config (per-client subs)
    this.tries = new Map(); // brokerId -> { trie, indexedThrough } (lazy; built on first resolve)
    this.sys = new Map(); // brokerId -> Set($SYS topic) — keeps /sys reads O(sys), not O(topics)
    this.recent = new Map(); // brokerId -> recent message ring (bounded)
    this.msgProps = new Map(); // brokerId -> Map(topic -> latest MQTT 5 props) — only touched when packets carry properties
    this.topicMeta = new Map(); // brokerId -> Array(slot -> {type, spark}) — a topic's classification never changes
    this.rowCache = new Map(); // brokerId -> Map(slot -> { count, row }) — read-path decode cache
    this.msgSeq = 0; // fast monotonic id (avoids uuid per message on the hot path)
    this.subscriptions = new Map(); // brokerId -> Set(topic filters)
    this.sparkplugDecoder = new SparkplugDecoder();
    this.codecs = null; // PayloadCodecs (services/codecs), attached by index.js; null = no decoding
    this.maxMsgProps = MAX_MSG_PROPS;
    this.subscribeRetries = SUBSCRIBE_RETRIES;
    this.subscribeRetryBaseMs = SUBSCRIBE_RETRY_BASE_MS;
    this.retryTimers = new Set();
    this.publishSummary = new Map(); // brokerId -> { count, topic, leadAt } for the current window
    this.topicIdleTtlMs = TOPIC_IDLE_TTL_MS;
    this.sweepCursor = new Map(); // brokerId -> next slot for the incremental idle sweep
    this.canary = new BrokerCanary(this); // opt-in publish->deliver probe (see brokerCanary.js)
    this.drops = new Map(); // brokerId -> { times: [ms], takenOver: n } unexpected session drops (posture)

    // unref so these background timers never keep the process alive on their own
    // (the HTTP server holds the event loop open in normal operation)
    this.cleanupTimer = setInterval(() => this.cleanupOldMessages(), 300000);
    this.statsTimer = setInterval(() => this.emitStats(), STATS_INTERVAL_MS);
    this.batchTimer = setInterval(() => this.flushBatches(), FLUSH_MS);
    this.publishTimer = setInterval(() => this.flushPublishSummary(), PUBLISH_SUMMARY_MS);
    this.sweepTimer = setInterval(() => this.sweepIdleTopics(), SWEEP_MS);
    this.cleanupTimer.unref?.();
    this.statsTimer.unref?.();
    this.batchTimer.unref?.();
    this.publishTimer.unref?.();
    this.sweepTimer.unref?.();
  }

  connectToBroker(config = {}) {
    const brokerId = config.id || uuidv4();
    if (this.clients.has(brokerId)) {
      throw new Error(`Broker ${brokerId} is already connected`);
    }
    const { brokerUrl, options, info } = this._prepareBroker(brokerId, config);
    const client = this._mqttConnect(brokerUrl, options);

    this.connections.set(brokerId, info);
    this.clients.set(brokerId, client);
    this.drops.set(brokerId, { times: [], takenOver: 0 });
    this.canary.configure(brokerId, info.canary);
    // Sparkplug topics (classified once per slot) are additionally queued
    // un-coalesced: NDATA/DDATA carry only changed metrics, so latest-wins
    // would lose data. See topicStore.js.
    this.stores.set(brokerId, new TopicStore(MAX_TOPICS, undefined, { queueClassifier: (t) => this.isSparkplugTopic(t) }));
    this.topicMeta.set(brokerId, []);
    this.sparkplug.set(brokerId, new SparkplugRegistry());
    this.sys.set(brokerId, new Set());
    this.recent.set(brokerId, []);
    this.msgProps.set(brokerId, new Map());
    this.rowCache.set(brokerId, new Map());
    this.subscriptions.set(brokerId, new Set());
    this.setupClientEventHandlers(client, brokerId);

    this.io.emit('mqtt-connection-attempt', { brokerId, connection: this.publicInfo(info) });
    return { brokerId, status: 'connecting' };
  }

  // Validate a broker config and build everything a connect needs, without
  // side effects — so updateBroker can reject a bad edit before touching the
  // live connection.
  _prepareBroker(brokerId, config) {
    if (!config.host) {
      throw new Error('host is required');
    }
    if (config.port !== undefined && config.port !== null && config.port !== '') {
      const p = Number(config.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new Error('port must be an integer between 1 and 65535');
      }
    }

    const protocol = config.protocol || (Number(config.port) === 8883 ? 'mqtts' : 'mqtt');
    if (!PROTOCOLS.includes(protocol)) {
      throw new Error(`protocol must be one of ${PROTOCOLS.join(', ')}`);
    }
    const isWebSocket = protocol === 'ws' || protocol === 'wss';
    // No invented WebSocket port defaults — brokers disagree (EMQX 8083/8084,
    // Mosquitto 9001, reverse proxies 443...), so ws/wss require an explicit
    // port; the 1883/8883 defaults stay for mqtt/mqtts only.
    if (isWebSocket && !Number(config.port)) {
      throw new Error(`port is required for ${protocol} connections`);
    }
    const port = Number(config.port) || (protocol === 'mqtts' ? 8883 : 1883);
    const wsPath = isWebSocket ? config.wsPath || '/mqtt' : undefined;
    if (isWebSocket && !wsPath.startsWith('/')) {
      throw new Error("wsPath must start with '/'");
    }
    const mqttVersion = config.mqttVersion === undefined ? 4 : Number(config.mqttVersion);
    if (mqttVersion !== 4 && mqttVersion !== 5) {
      throw new Error('mqttVersion must be 4 or 5');
    }
    const subscribeFilter = config.subscribeFilter === undefined ? '#' : config.subscribeFilter;
    if (typeof subscribeFilter !== 'string' || subscribeFilter.length === 0) {
      throw new Error('subscribeFilter must be a non-empty topic filter');
    }
    const canaryError = validateCanaryConfig(config.canary);
    if (canaryError) throw new Error(canaryError);
    // Brokers may be on loopback or the LAN (no egress guard), but never on a link-local or
    // cloud-metadata address: a literal or metadata name is refused here, a name that resolves to one
    // is refused by the connect-time lookup below (every reconnect resolves through it).
    const literal = String(config.host).replace(/^\[|\]$/g, '');
    if (egressGuard.isLinkLocalOrMetadata(literal) || egressGuard.isMetadataName(literal)) {
      throw new egressGuard.EgressBlockedError(literal, egressGuard.LINK_LOCAL_REASON, 'MQTT broker');
    }
    const clientId = config.clientId || `manifold_${Date.now()}`;
    const brokerUrl = `${protocol}://${config.host}:${port}${isWebSocket ? wsPath : ''}`;

    const options = {
      clientId,
      keepalive: Number(config.keepalive) || 60,
      connectTimeout: Number(config.timeout) || 15000,
      reconnectPeriod: config.reconnect === false ? 0 : Number(config.reconnectPeriod) || 5000,
      clean: config.cleanSession !== false,
      rejectUnauthorized: config.rejectUnauthorized !== false
    };

    if (mqttVersion === 5) options.protocolVersion = 5;

    // Connect-time address check. mqtts: tls.connect takes `lookup`; ws/wss: the ws library hands
    // wsOptions to http(s).request, which takes it too; plain TCP: mqtt.js does not pass it on to
    // net.createConnection, so _mqttConnect builds that stream itself (customStream).
    const lookup = egressGuard.linkLocalGuardLookup('MQTT broker');
    options.lookup = lookup;
    if (isWebSocket) options.wsOptions = { lookup };
    if (protocol === 'mqtt') {
      options.customStream = () => net.createConnection({ host: literal, port, lookup });
    }
    // With an outbound proxy (MANIFOLD_PROXY) a broker on a public address is reached through a
    // CONNECT tunnel; a broker on loopback, the LAN or the no-proxy list connects directly with the
    // lookup above. Without a proxy nothing below runs. See outboundProxy.js.
    const proxyRouter = outboundProxy.router();
    const viaRouter = proxyRouter.enabled && !proxyRouter.bypass(literal);

    if (config.username) {
      options.username = config.username;
      options.password = config.password || '';
    }
    if (protocol === 'mqtts' || protocol === 'wss') {
      if (config.ca) options.ca = config.ca;
      if (config.cert) options.cert = config.cert;
      if (config.key) options.key = config.key;
    }

    const info = {
      id: brokerId,
      name: config.name || `${config.host}:${port}`,
      host: config.host,
      port,
      protocol,
      wsPath, // undefined for mqtt/mqtts — dropped by JSON serialization
      mqttVersion,
      clientId,
      username: config.username || null,
      autoSubscribe: config.autoSubscribe !== false,
      // Security facts for the posture view (no secrets: the password itself is never kept here).
      hasPassword: Boolean(config.password),
      // How the connection leaves this machine: null (direct, no outbound proxy in play) or
      // { via: 'proxy' | 'direct', proxy: 'host:port' | null } once a proxy router decided.
      route: null,
      tls: protocol === 'mqtts' || protocol === 'wss' ? { verify: options.rejectUnauthorized, hasCa: Boolean(config.ca), hasClientCert: Boolean(config.cert), certificate: null } : null,
      // What the broker actually granted for the intake subscription (it can differ from the request).
      intake: { requested: subscribeFilter, granted: null, qos: null, via: null },
      sysSubscription: null, // 'granted' | 'refused' once the $SYS/# subscription is answered
      canary: normalizeCanaryConfig(config.canary, brokerId),
      // Intake filter: what autoSubscribe subscribes to on connect. Shared
      // subscriptions ($share/<group>/<filter>) work too — messages still
      // arrive on the real topic, so nothing downstream changes.
      subscribeFilter,
      // Intake durability: QoS 0 subscriptions silently shed messages under
      // broker pressure — no pipeline can be more reliable than its intake, so
      // the explorer subscription defaults to QoS 1.
      subscribeQos: [0, 1, 2].includes(Number(config.subscribeQos)) ? Number(config.subscribeQos) : 1,
      // 0 = reconnect forever (mqtt.js default); >0 = give up after N attempts.
      maxReconnect: Number(config.maxReconnect) > 0 ? Number(config.maxReconnect) : 0,
      reconnectCount: 0,
      status: 'connecting',
      connectedAt: null,
      lastActivity: new Date(),
      lastError: null,
      metrics: {
        messagesReceived: 0,
        messagesSent: 0,
        bytesReceived: 0,
        bytesSent: 0,
        topicCount: 0,
        errors: 0,
        sparkplugCoalesced: 0, // Sparkplug messages that overflowed the per-flush queue (latest-wins)
        droppedProps: 0 // MQTT 5 property entries refused past MAX_MSG_PROPS
      }
    };
    if (viaRouter) this._routeThroughProxy({ proxyRouter, options, info, host: literal, port, protocol, lookup });
    return { brokerUrl, options, info };
  }

  // The text of a connection error. On a tunnelled connection an error that does not already name
  // the proxy gets the hop appended, so "socket hang up" is not mistaken for a broker on the LAN.
  _errorText(info, error) {
    const message = error && error.message ? error.message : String(error);
    if (info.route?.via !== 'proxy' || outboundProxy.proxyErrorOf(error) || message.includes(info.route.proxy)) return message;
    return `${message} (through proxy ${info.route.proxy})`;
  }

  /**
   * Make every (re)connect of this broker ask the proxy router first. TLS to the broker stays end
   * to end inside the tunnel: same server name, same CA / client certificate / verification setting.
   * `info.route` records how the last connection attempt went out ({ via, proxy }), for the UI.
   */
  _routeThroughProxy({ proxyRouter, options, info, host, port, protocol, lookup }) {
    const secure = protocol === 'mqtts' || protocol === 'wss';
    const tlsOptions = secure ? { ca: options.ca, cert: options.cert, key: options.key, rejectUnauthorized: options.rejectUnauthorized } : null;
    const open = (signal) =>
      outboundProxy.connect({ router: proxyRouter, host, port, tls: tlsOptions, lookup, timeoutMs: options.connectTimeout, signal }).then((r) => {
        info.route = { via: r.via, proxy: r.proxy };
        return r;
      });
    if (protocol === 'mqtt' || protocol === 'mqtts') {
      options.customStream = () => new outboundProxy.TunnelStream({ open, target: outboundProxy.hostPort(host, port) });
    } else {
      // ws / wss: the WebSocket handshake runs over the socket handed back here.
      options.wsOptions = {
        createConnection: (_opts, callback) => {
          open().then((r) => callback(null, r.socket), (err) => callback(err));
        }
      };
    }
  }

  // Seam over mqtt.connect (mqtt v5 exports non-configurable getters, so the
  // module itself can't be stubbed) — tests intercept URL/options here.
  _mqttConnect(url, options) {
    if (typeof options.customStream === 'function') {
      const { customStream, ...rest } = options;
      const u = new URL(url);
      const client = new mqtt.MqttClient(customStream, { ...rest, protocol: 'mqtt', host: u.hostname, hostname: u.hostname, port: Number(u.port) || 1883 });
      client.on('error', () => {}); // as mqtt.connect does: the manager's own handler reports errors
      return client;
    }
    return mqtt.connect(url, options);
  }

  setupClientEventHandlers(client, brokerId) {
    const info = this.connections.get(brokerId);
    // Terminal error (gave up after maxReconnect): survives 'close'. Any other
    // error is transient — mqtt.js reconnects — so 'close' moves it to offline.
    let gaveUp = false;

    client.on('connect', () => {
      gaveUp = false;
      info.status = 'connected';
      info.connectedAt = new Date();
      info.lastError = null;
      info.reconnectCount = 0; // a successful connect resets the retry counter
      this._captureCertificate(client, info);
      this.canary.onConnect(brokerId, client);
      this.io.emit('mqtt-connected', { brokerId, connection: this.publicInfo(info) });

      if (info.autoSubscribe) {
        this.subscribe(brokerId, info.subscribeFilter, info.subscribeQos, { intake: true });
        // `#` does not match topics beginning with `$` (MQTT spec), so subscribe
        // to the broker's `$SYS` tree separately for audit/health stats. Brokers
        // that don't publish `$SYS` simply deliver nothing here ($SYS stays QoS 0
        // — it's periodic diagnostics, losing one sample is meaningless).
        this.subscribe(brokerId, '$SYS/#', 0, { quiet: true, sys: true });
      }
    });

    client.on('message', (topic, message, packet) => {
      this.handleMessage(brokerId, topic, message, packet);
    });

    client.on('error', (error) => {
      // An error on a session that is still up (e.g. a rejected publish) is
      // recorded but does not change the connection status.
      if (!client.connected && info.status !== 'disconnected') info.status = 'error';
      info.lastError = this._errorText(info, error);
      info.metrics.errors++;
      this.io.emit('mqtt-error', { brokerId, error: info.lastError });
    });

    // MQTT 5 brokers say why they close a session; 0x8E means another client took over this client ID.
    client.on('disconnect', (packet) => {
      if (packet?.reasonCode === SESSION_TAKEN_OVER) {
        const d = this.drops.get(brokerId);
        if (d) d.takenOver++;
      }
    });

    client.on('close', () => {
      this.canary.onDisconnect(brokerId);
      if (info.status === 'connected') {
        const d = this.drops.get(brokerId);
        if (d) {
          d.times.push(Date.now());
          if (d.times.length > DROP_HISTORY) d.times.shift();
        }
      }
      // Keep a terminal 'error' (gave up after max retries) rather than
      // downgrading it to 'offline'; a transient error becomes 'offline'
      // (lastError keeps the reason) until the reconnect cycle moves it on.
      if (info.status !== 'disconnected' && !gaveUp) {
        info.status = 'offline';
        this.io.emit('mqtt-offline', { brokerId });
      }
    });

    client.on('reconnect', () => {
      info.reconnectCount = (info.reconnectCount || 0) + 1;
      if (info.maxReconnect && info.reconnectCount > info.maxReconnect) {
        gaveUp = true;
        info.status = 'error';
        info.lastError = `Gave up after ${info.maxReconnect} reconnect attempt(s)`;
        info.metrics.errors++;
        this.io.emit('mqtt-error', { brokerId, error: info.lastError });
        client.end(true);
        return;
      }
      info.status = 'reconnecting';
      this.io.emit('mqtt-reconnecting', { brokerId, attempt: info.reconnectCount });
    });
  }

  // Hot path — runs once per publish. Kept deliberately minimal so the manager
  // can sustain very high publish rates (millions/sec): no JSON parse, no uuid,
  // no per-message allocation of a message object. The store keeps only the
  // latest payload per topic (as a latin1 string in a struct-of-arrays) and marks
  // the topic dirty; the actual message object is built once per topic at flush
  // time (coalescing). See topicStore.js for the memory model.
  handleMessage(brokerId, topic, message, packet) {
    const info = this.connections.get(brokerId);
    const store = this.stores.get(brokerId);
    if (!info || !store) return;

    // Canary probes are claimed here, before anything else sees them: not the topic store (so not the topic
    // tree, UNS, recorder, pipelines, mappings or alerts either) and not the broker's message counters.
    if (this.canary.claims(brokerId, topic)) {
      this.canary.onDelivery(brokerId, topic, message);
      return;
    }

    info.metrics.messagesReceived++;
    info.metrics.bytesReceived += message.length;

    // A topic refused by the store cap gets no side-table entries either.
    if (!store.ingest(topic, message, packet.qos, packet.retain)) return;
    info.metrics.topicCount = store.topicCount();
    // MQTT 5 per-message properties ride in a side map keyed by topic. A later
    // publish without the surfaced keys clears the topic's stale entry — also
    // when it carries no properties block at all (packet.properties undefined),
    // so old properties can't outlive their message. The map is only touched
    // when this packet has properties or the broker surfaced some before, which
    // keeps the v4 / no-property hot path lookup-free. Bounded (MAX_MSG_PROPS)
    // and cleared on eviction / broker removal.
    const propMap = this.msgProps.get(brokerId);
    if (propMap && (packet.properties || propMap.size > 0)) {
      const props = packet.properties ? pickPacketProperties(packet.properties) : null;
      if (!props) propMap.delete(topic);
      else if (propMap.size < this.maxMsgProps || propMap.has(topic)) propMap.set(topic, props);
      else info.metrics.droppedProps++;
    }
    // One char-code check per message; $SYS traffic is low-rate and tracking the
    // set here keeps the /sys endpoint O(|$SYS|) instead of scanning every topic.
    if (topic.charCodeAt(0) === 36 /* '$' */ && topic.startsWith('$SYS/')) {
      this.sys.get(brokerId)?.add(topic);
    }
  }

  // Build the full message object for a drained topic row (parse, type
  // detection, Sparkplug decode). Runs at most once per topic per flush.
  // `row` is a TopicStore row: { topic, buffer, qos, retain, ts, count }.
  //
  // Payload codecs (services/codecs): a codec binding that matches the topic is
  // tried first (a Protobuf or Avro payload can be valid UTF-8); a binary
  // payload with no binding is offered to the conservative CBOR / MessagePack
  // auto-detection. A failed decode falls through to the plain handling below,
  // so a bad payload or schema never blocks ingest. Sparkplug topics have their
  // own decoder and skip both. `count: false` (read path) leaves codec counters alone.
  buildMessage(brokerId, row, { count = true } = {}) {
    const message = row.buffer;
    let payload;
    let payloadFormat = 'text';
    let decoded = null; // codec result: { value, codec, sourceTimestamp? } | { error, codec } | { raw, codec }
    const codecs = this.codecs;
    // Sparkplug classification from the per-slot cache when it exists (no regex per message).
    const sparkOf = () => {
      const m = row.slot !== undefined ? this.topicMeta.get(brokerId)?.[row.slot] : undefined;
      return m ? m.spark : this.isSparkplugTopic(row.topic);
    };
    let codecsApply = Boolean(codecs) && !row.truncated;
    if (codecsApply && codecs.hasBindings()) {
      if (sparkOf()) codecsApply = false;
      else decoded = codecs.decodeBound(brokerId, row.topic, message, { count });
    }
    if (decoded && decoded.value !== undefined) {
      payload = decoded.value;
      payloadFormat = 'decoded';
    } else if (row.truncated) {
      // Oversized payload: only the first maxPayloadBytes were retained. Do not
      // JSON.parse a partial buffer — surface it as a bounded preview instead.
      payloadFormat = 'large';
      payload = `[payload truncated: ${row.fullSize} bytes]`;
    } else {
      const text = message.toString('utf8');
      let parsed = false;
      // Only attempt JSON.parse when the payload can start a JSON value: a
      // failed parse throws (and captures a stack), which for binary payloads
      // such as Sparkplug protobuf — now decoded once per MESSAGE, not per
      // topic per flush — dominated the flush. Same results either way.
      if (mayBeJson(text)) {
        try {
          payload = JSON.parse(text);
          payloadFormat = 'json';
          parsed = true;
        } catch {
          // not JSON after all
        }
      }
      if (!parsed) {
        payload = text;
        if (text.includes('�')) {
          payloadFormat = 'binary';
          payload = message.toString('base64');
          if (codecsApply && !decoded && !sparkOf()) {
            const auto = codecs.decodeAuto(message, { count });
            if (auto) {
              decoded = auto;
              payload = auto.value;
              payloadFormat = 'decoded';
            }
          }
        }
      }
    }

    // Topic classification is a pure function of the topic string — cache it
    // by slot instead of re-running the substring scans per flushed message.
    let meta;
    const metaArr = this.topicMeta.get(brokerId);
    if (metaArr && row.slot !== undefined) {
      meta = metaArr[row.slot];
      if (!meta) {
        meta = { type: this.detectMessageType(row.topic, payload), spark: this.isSparkplugTopic(row.topic) };
        metaArr[row.slot] = meta;
      }
    } else {
      meta = { type: this.detectMessageType(row.topic, payload), spark: this.isSparkplugTopic(row.topic) };
    }

    const messageObj = {
      id: ++this.msgSeq,
      brokerId,
      topic: row.topic,
      payload,
      payloadFormat,
      qos: row.qos,
      retain: row.retain,
      timestamp: new Date(row.ts).toISOString(),
      size: message.length,
      type: meta.type === 'json' || meta.type === 'text' ? (typeof payload === 'object' && payload !== null ? 'json' : 'text') : meta.type
    };

    // MQTT 5 properties observed on the topic's latest publish (v5 sessions only).
    const props = this.msgProps.get(brokerId)?.get(row.topic);
    if (props) messageObj.properties = props;

    // Which codec decoded the payload ({ name, bindingId?, binding?, auto? }), or
    // why the bound codec could not (the payload then shows as it arrived).
    if (decoded && decoded.codec && !decoded.raw) {
      if (decoded.error) messageObj.codecError = { ...decoded.codec, error: decoded.error };
      else {
        messageObj.codec = decoded.codec;
        if (Number.isFinite(decoded.sourceTimestamp)) messageObj.sourceTimestamp = decoded.sourceTimestamp;
      }
    }

    // Source time and quality, when the payload carries them. `timestamp`
    // stays arrival time; consumers prefer `sourceTimestamp` / `quality` when
    // present (absent means: arrival time, quality Good).
    if (payloadFormat === 'json' || payloadFormat === 'decoded') {
      const tvq = tvqOf(payload);
      if (tvq) {
        if (tvq.t !== undefined) messageObj.sourceTimestamp = tvq.t;
        if (tvq.q !== undefined) messageObj.quality = tvq.q;
      }
    }

    if (meta.spark) {
      // STATE messages are plain JSON/text host-status certificates, not
      // protobuf — decoding them as Sparkplug payloads would just flag noise.
      if (/^spBv1\.0\/STATE\//.test(row.topic)) {
        messageObj.type = 'sparkplug';
      } else {
        try {
          const sp = this.sparkplugDecoder.decode(message);
          messageObj.sparkplug = sp;
          messageObj.type = 'sparkplug';
          if (sp.timestamp instanceof Date) messageObj.sourceTimestamp = sp.timestamp.getTime();
          // Per-metric source time and declared quality, as plain numbers.
          for (const m of sp.metrics) {
            if (!m) continue;
            if (m.timestamp instanceof Date) m.sourceTimestamp = m.timestamp.getTime();
            const q = sparkplugQuality(m.properties);
            if (q !== undefined) m.quality = q;
          }
        } catch (error) {
          messageObj.sparkplugError = error.message;
        }
      }
    }
    return messageObj;
  }

  // Fold one Sparkplug message into the device topology (identity from the
  // topic, metrics from the decoded payload) and resolve alias-only DATA
  // metric names (learned from BIRTH) onto the object BEFORE the tap, so
  // pipelines / sparkplugFlatten see real names.
  _foldSparkplug(registry, messageObj, ts) {
    // Raw payload rides along for STATE host certificates, whose online/offline
    // verdict lives in the (non-protobuf) payload body.
    registry.update(messageObj.topic, messageObj.sparkplug || null, ts, messageObj.payload);
    if (messageObj.sparkplug && Array.isArray(messageObj.sparkplug.metrics)) {
      registry.resolveMetricNames(messageObj.topic, messageObj.sparkplug.metrics);
    }
  }

  // Message tap for the DataOps engines (pipelines, recorder, contracts,
  // models, bindings). EventEmitter.emit is synchronous, so a throwing engine
  // listener would otherwise propagate out of the flush interval and crash the
  // whole process — one bad broker message must not take down the control plane.
  _tap(brokerId, messageObj) {
    try {
      this.emit('message', messageObj);
    } catch (error) {
      this.tapErrors = (this.tapErrors || 0) + 1;
      console.warn(`mqtt message tap threw for ${brokerId} "${messageObj.topic}": ${error.message}`);
    }
  }

  // Coalesce: for every topic touched since the last flush, build ONE message
  // (its latest value) and forward that. A topic hammered a million times in the
  // flush window produces a single forwarded update, so socket + client load is
  // bounded by the number of *topics* touched, not the publish rate. Beyond
  // FORWARD_CAP topics per flush we forward a sample (server still counts all).
  //
  // Sparkplug is the exception: NDATA/DDATA carry only the metrics that
  // changed, and BIRTH/DEATH/seq semantics need every message, so Sparkplug
  // topics are queued un-coalesced by the store (bounded per flush; overflow
  // degrades to latest-wins and is counted). Each queued message is decoded
  // and delivered in arrival order to the registry and the tap; the UI batch
  // still gets only the latest per topic.
  flushBroker(brokerId) {
    const store = this.stores.get(brokerId);
    if (!store) return;

    const queued = store.drainQueued();
    const rows = store.drain();
    if (rows.length === 0 && queued.length === 0) return;

    const ring = this.recent.get(brokerId);
    const registry = this.sparkplug.get(brokerId);
    const info = this.connections.get(brokerId);
    const batch = [];
    let forwarded = 0;

    const tap = this.listenerCount('message') > 0;

    // 1. Un-coalesced Sparkplug, in arrival order. The last object built per
    // slot is that topic's latest value and is reused for the UI batch below.
    let latestQueued = null;
    if (queued.length) {
      latestQueued = new Map();
      for (const qrow of queued) {
        const messageObj = this.buildMessage(brokerId, qrow);
        if (tap) messageObj.topicParts = messageObj.topic.split('/');
        if (registry) this._foldSparkplug(registry, messageObj, qrow.ts);
        if (tap) this._tap(brokerId, messageObj);
        latestQueued.set(qrow.slot, messageObj);
      }
    }
    if (info) info.metrics.sparkplugCoalesced = store.sparkOverflow;

    // Activity cache for branch-silent rules: O(depth) per touched topic, and
    // only once the (lazy) trie exists.
    const trieEntry = this.tries.get(brokerId);
    const leaves = trieEntry ? trieEntry.leaves : null;

    // Stores built without a queue classifier (tests, tools) keep the old
    // coalesced Sparkplug path.
    const legacySpark = store.queueClassifier === null;
    let lastActivityTs = 0;
    for (const row of rows) {
      if (row.ts > lastActivityTs) lastActivityTs = row.ts;
      if (leaves !== null) {
        const leaf = leaves[row.slot];
        if (leaf !== undefined) trieEntry.trie.touch(leaf, row.ts);
      }

      const needForward = forwarded < FORWARD_CAP;

      if (latestQueued !== null && store.queued[row.slot] === 1) {
        // Already folded and tapped above, message by message.
        if (!needForward) continue;
        const messageObj = latestQueued.get(row.slot) || this.buildMessage(brokerId, row);
        batch.push(messageObj);
        forwarded++;
        if (ring) {
          ring.push(messageObj);
          if (ring.length > RING_TRIM_AT) ring.splice(0, ring.length - GLOBAL_RECENT);
        }
        continue;
      }

      const needSpark = legacySpark && registry && this.isSparkplugTopic(row.topic);
      // If nothing will consume this row's built object — no tap listener, past
      // the forward cap, and not Sparkplug — skip the JSON.parse / protobuf
      // decode entirely. A wide fan-out burst (tens of thousands of distinct
      // topics in one flush) no longer does unbounded synchronous work.
      if (!tap && !needForward && !needSpark) continue;

      const messageObj = this.buildMessage(brokerId, row);
      // Split once here; every tap engine matches on segments.
      if (tap) messageObj.topicParts = messageObj.topic.split('/');
      if (needSpark) this._foldSparkplug(registry, messageObj, row.ts);
      if (tap) this._tap(brokerId, messageObj);

      if (needForward) {
        batch.push(messageObj);
        forwarded++;
        if (ring) {
          ring.push(messageObj);
          if (ring.length > RING_TRIM_AT) ring.splice(0, ring.length - GLOBAL_RECENT);
        }
      }
    }

    if (info && lastActivityTs) info.lastActivity = new Date(lastActivityTs);

    // Serializing the batch for zero sockets is pure waste (headless deploys,
    // MCP-only usage) — skip the emit when nobody is listening. volatile: live
    // telemetry is loss-tolerant (the topic store is the source of truth), so a
    // slow/stalled client's packets are dropped rather than queued unbounded in
    // server memory.
    if (batch.length && (this.io.engine?.clientsCount ?? 1) > 0) {
      // volatile drops packets for lagging sockets rather than queuing them in
      // server memory; fall back to plain emit for io stubs without it (tests).
      (this.io.volatile || this.io).emit('mqtt-messages', batch);
    }
  }

  flushBatches() {
    for (const brokerId of this.stores.keys()) this.flushBroker(brokerId);
  }

  // opts: { quiet } expected refusals are not reported as errors (the $SYS tree is often off limits);
  // { intake } this is the configured intake filter: its grant is recorded and a refused root wildcard walks the
  // fallback ladder; { sys } records whether $SYS/# was granted.
  subscribe(brokerId, topic, qos = 0, opts = {}) {
    this._subscribe(brokerId, topic, qos, 0, opts);
  }

  _subscribe(brokerId, topic, qos, attempt, opts = {}) {
    const client = this.requireClient(brokerId);
    const info = this.connections.get(brokerId);
    client.subscribe(topic, { qos }, (error, granted) => {
      // A broker can accept the packet but refuse the grant (SUBACK 0x80).
      // Stock EMQX does exactly this for QoS 1+ subscriptions to bare '#'
      // (its default ACL allows them only at QoS 0) — without a fallback the
      // explorer would sit connected and silently ingest nothing. mqtt.js
      // surfaces the refusal as an error carrying the SUBACK packet (granted
      // codes >= 128); older versions reported it via granted[].qos === 128.
      const refused =
        (Array.isArray(error?.packet?.granted) && error.packet.granted.some((c) => c >= 128)) ||
        (!error && granted?.length && granted.every((g) => g.qos === 128));
      if (refused) {
        if (qos > 0) {
          this.io.emit('subscription-downgraded', {
            brokerId,
            topic,
            from: qos,
            to: 0,
            reason: 'broker refused the grant at this QoS (SUBACK 0x80) — retrying at QoS 0'
          });
          this._subscribe(brokerId, topic, 0, 0, opts);
        } else if (opts.intake && WILDCARD_FALLBACKS[topic]) {
          const next = WILDCARD_FALLBACKS[topic];
          this.io.emit('subscription-fallback', {
            brokerId,
            topic,
            fallback: next,
            reason: `The broker's ACL refuses '${topic}'. Subscribing to '${next}', which covers everything with more levels.`
          });
          // Each rung restarts at the configured intake QoS so a broker that grants the broader filter durably
          // is not stuck at QoS 0.
          this._subscribe(brokerId, next, info?.subscribeQos ?? 0, 0, opts);
        } else {
          if (opts.sys && info) info.sysSubscription = 'refused';
          if (opts.intake && info) info.intake = { ...info.intake, granted: null, qos: null, via: 'refused' };
          if (!opts.quiet) this.io.emit('subscription-error', { brokerId, topic, error: 'subscription refused by broker (SUBACK 0x80)' });
        }
        return;
      }
      if (error) {
        // Not a refusal: a timeout, a busy or reconnecting client. Retry with
        // exponential backoff, bounded; surface only the final failure. A
        // retry is dropped if the client was replaced or went down meanwhile
        // (autoSubscribe re-subscribes on the next connect).
        if (attempt < this.subscribeRetries) {
          const timer = setTimeout(() => {
            this.retryTimers.delete(timer);
            if (this.clients.get(brokerId) !== client || this.connections.get(brokerId)?.status !== 'connected') return;
            try {
              this._subscribe(brokerId, topic, qos, attempt + 1, opts);
            } catch {
              // went away between the check and the call — nothing to retry
            }
          }, this.subscribeRetryBaseMs * 2 ** attempt);
          timer.unref?.();
          this.retryTimers.add(timer);
          return;
        }
        if (!opts.quiet) this.io.emit('subscription-error', { brokerId, topic, error: error.message, attempts: attempt + 1 });
        return;
      }
      this.subscriptions.get(brokerId)?.add(topic);
      if (info) {
        if (opts.sys) info.sysSubscription = 'granted';
        if (opts.intake) {
          info.intake = { requested: info.intake.requested, granted: topic, qos: granted?.[0]?.qos ?? qos, via: topic === info.intake.requested ? 'requested' : 'fallback' };
        }
      }
      this.io.emit('subscription-success', { brokerId, topic, qos, granted });
    });
  }

  unsubscribe(brokerId, topic) {
    const client = this.requireClient(brokerId);
    client.unsubscribe(topic, (error) => {
      if (error) {
        this.io.emit('unsubscription-error', { brokerId, topic, error: error.message });
        return;
      }
      this.subscriptions.get(brokerId)?.delete(topic);
      this.io.emit('unsubscription-success', { brokerId, topic });
    });
  }

  // Async contract: publish() NEVER throws synchronously. Callers in timer
  // callbacks (replayer, model engine) attach .catch() to the returned
  // promise — a synchronous throw from requireClient would escape those
  // handlers and take down the process as an uncaught exception.
  async publish(brokerId, topic, payload, options = {}) {
    const client = this.requireClient(brokerId);
    const info = this.connections.get(brokerId);
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);

    const opts = { qos: options.qos || 0, retain: options.retain || false };
    // MQTT 5 publish properties only exist on v5 sessions — mqtt.js errors if
    // they're sent over a v4 connection, so they're silently dropped there.
    if (options.properties && info.mqttVersion === 5) opts.properties = options.properties;

    return new Promise((resolve, reject) => {
      client.publish(topic, body, opts, (error) => {
        if (error) {
          info.metrics.errors++;
          this.io.emit('publish-error', { brokerId, topic, error: error.message });
          return reject(error);
        }
        info.metrics.messagesSent++;
        info.metrics.bytesSent += body.length;
        info.lastActivity = new Date();
        this._notePublished(brokerId, topic);
        resolve({ brokerId, topic, size: body.length });
      });
    });
  }

  // publish-success rate bound. Pipelines and bindings publish one message per
  // output, so a per-publish emit to every socket scales with throughput. The
  // client only logs it (`{ brokerId, topic }`), so: the first publish in a
  // window is emitted at once (an interactive publish still logs instantly),
  // the rest are folded into one volatile summary per broker per window with
  // the same shape plus `count` (publishes covered) — at most two emits per
  // broker per PUBLISH_SUMMARY_MS.
  _notePublished(brokerId, topic) {
    let s = this.publishSummary.get(brokerId);
    if (!s) {
      s = { count: 0, topic: null, lead: false };
      this.publishSummary.set(brokerId, s);
    }
    if (!s.lead) {
      s.lead = true;
      this.io.emit('publish-success', { brokerId, topic, count: 1, timestamp: new Date().toISOString() });
      return;
    }
    s.count++;
    s.topic = topic;
  }

  flushPublishSummary() {
    for (const [brokerId, s] of this.publishSummary) {
      if (s.count === 0) {
        // Idle window: re-arm the leading edge; forget brokers that went quiet.
        if (s.lead) s.lead = false;
        else this.publishSummary.delete(brokerId);
        continue;
      }
      (this.io.volatile || this.io).emit('publish-success', {
        brokerId,
        topic: s.topic,
        count: s.count,
        timestamp: new Date().toISOString()
      });
      s.count = 0;
      s.topic = null;
      // lead stays set: a busy broker keeps to one summary per window.
    }
  }

  /**
   * Identity of an intake connection: protocol + host + port + wsPath +
   * username + subscribe filter (host compared case-insensitively). Two
   * connections to ONE broker with a different filter or user are legitimate
   * (e.g. a narrow filter per tenant); an exact repeat double-counts every
   * message, so POST/PUT refuse it. clientId is deliberately NOT part of the
   * identity. Returns null for a config that does not validate (the caller
   * reports that error separately).
   */
  brokerIdentity(config = {}) {
    let info;
    try {
      info = this._prepareBroker('identity', config).info;
    } catch {
      return null;
    }
    return [info.protocol, String(info.host).toLowerCase(), info.port, info.wsPath || '', info.username || '', info.subscribeFilter].join('|');
  }

  /** The existing connection (other than `exceptId`) with the same identity, as { id, name }, or null. */
  findDuplicateBroker(config, exceptId = null) {
    const want = this.brokerIdentity(config);
    if (!want) return null;
    for (const [id, info] of this.connections) {
      if (id === exceptId) continue;
      if (this.brokerIdentity({ ...info, subscribeFilter: info.subscribeFilter }) === want) return { id, name: info.name || id };
    }
    return null;
  }

  // Update a saved broker's config in place: validate first (a bad body must
  // not tear down the existing connection), then disconnect the old client and
  // start a fresh connect under the SAME id — subscriptions re-apply through
  // autoSubscribe on connect, exactly like a newly added broker.
  updateBroker(brokerId, config = {}) {
    const next = { ...config, id: brokerId };
    this._prepareBroker(brokerId, next); // throws on an invalid edit; nothing touched yet
    if (this.connections.has(brokerId)) this.disconnectFromBroker(brokerId);
    return this.connectToBroker(next);
  }

  disconnectFromBroker(brokerId) {
    const client = this.clients.get(brokerId);
    const info = this.connections.get(brokerId);
    if (!client && !info) {
      throw new Error(`Unknown broker ${brokerId}`);
    }

    if (info) info.status = 'disconnected';
    if (client) {
      client.end(true);
      this.clients.delete(brokerId);
    }
    this.connections.delete(brokerId);
    this.stores.delete(brokerId);
    this.topicMeta.delete(brokerId);
    this.sparkplug.delete(brokerId);
    this.admin.delete(brokerId);
    this.tries.delete(brokerId);
    this.sys.delete(brokerId);
    this.recent.delete(brokerId);
    this.msgProps.delete(brokerId);
    this.rowCache.delete(brokerId);
    this.subscriptions.delete(brokerId);
    this.publishSummary.delete(brokerId);
    this.sweepCursor.delete(brokerId);
    this.canary.remove(brokerId);
    this.drops.delete(brokerId);
    this.io.emit('mqtt-disconnected', { brokerId });
    return { brokerId, status: 'disconnected' };
  }

  requireClient(brokerId) {
    const client = this.clients.get(brokerId);
    const info = this.connections.get(brokerId);
    if (!client || !info || info.status !== 'connected') {
      throw new Error(`Broker ${brokerId} is not connected`);
    }
    return client;
  }

  detectMessageType(topic, payload) {
    if (this.isSparkplugTopic(topic)) return 'sparkplug';
    const lower = topic.toLowerCase();
    if (lower.includes('alarm') || lower.includes('alert')) return 'alarm';
    if (lower.includes('command') || lower.includes('/cmd')) return 'command';
    if (lower.includes('config') || lower.includes('settings')) return 'configuration';
    if (lower.includes('telemetry') || lower.includes('sensor') || lower.includes('status')) return 'telemetry';
    if (typeof payload === 'object' && payload !== null) return 'json';
    return 'text';
  }

  isSparkplugTopic(topic) {
    return topic.startsWith('spBv1.0/') ||
      /\/(N|D)(BIRTH|DEATH|DATA|CMD)\//.test(`/${topic}/`);
  }

  emitStats() {
    if (this.connections.size === 0) return;
    const stats = [];
    this.connections.forEach((info, brokerId) => {
      const store = this.stores.get(brokerId);
      stats.push({
        brokerId,
        status: info.status,
        metrics: {
          ...info.metrics,
          droppedTopics: store?.dropped || 0,
          // Latched true once the topic cap refused a topic (cleared only if
          // idle eviction makes room): new topics are invisible everywhere.
          topicCapReached: Boolean(store?.capReached),
          evictedTopics: store?.evicted || 0
        },
        lastActivity: info.lastActivity,
        canary: this.canary.summary(brokerId)
      });
    });
    this.io.emit('broker-stats', stats);
  }

  cleanupOldMessages() {
    const cutoff = Date.now() - MESSAGE_TTL_MS;
    this.recent.forEach((ring, brokerId) => {
      this.recent.set(
        brokerId,
        ring.filter((msg) => new Date(msg.timestamp).getTime() > cutoff)
      );
    });
  }

  publicInfo(info) {
    const { metrics, ...rest } = info;
    return { ...rest, metrics: { ...metrics } };
  }

  // The TLS peer certificate of a live session, read from the socket Manifold already holds (nothing is
  // probed). Only plain TLS sockets expose it; WebSocket transports leave it unknown.
  _captureCertificate(client, info) {
    if (!info.tls) return;
    try {
      const raw = client.stream?.getPeerCertificate?.();
      if (raw && raw.valid_to) {
        info.tls.certificate = {
          validTo: raw.valid_to,
          subject: raw.subject?.CN || null,
          issuer: raw.issuer?.CN || null,
          selfSigned: Boolean(raw.issuer && raw.subject && raw.issuer.CN === raw.subject.CN)
        };
      }
    } catch {
      // not available on this transport
    }
  }

  /** Read-only security assessment of a connection (see brokerPosture.js); null for an unknown broker. */
  getPosture(brokerId) {
    const info = this.connections.get(brokerId);
    if (!info) return null;
    const d = this.drops.get(brokerId) || { times: [], takenOver: 0 };
    const subs = this.getSubscriptions(brokerId).filter((t) => !t.startsWith('$SYS/'));
    return assessPosture({
      protocol: info.protocol,
      host: info.host,
      port: info.port,
      clientId: info.clientId,
      tls: Boolean(info.tls),
      tlsVerify: info.tls?.verify,
      hasCa: info.tls?.hasCa,
      certificate: info.tls?.certificate || null,
      username: info.username,
      hasPassword: info.hasPassword,
      mqttVersion: info.mqttVersion,
      subscribeFilter: info.subscribeFilter,
      autoSubscribe: info.autoSubscribe,
      // What is actually subscribed wins over what was asked for (a fallback may have replaced '#').
      effectiveFilters: info.intake?.granted ? [info.intake.granted] : subs,
      sysReadable: (this.sys.get(brokerId)?.size || 0) > 0,
      drops: d.times,
      sessionTakenOver: d.takenOver,
      viaProxy: info.route?.via === 'proxy' ? info.route.proxy : null
    });
  }

  getCanary(brokerId) {
    if (!this.connections.has(brokerId)) return null;
    return this.canary.getStatus(brokerId);
  }

  getConnections() {
    return Array.from(this.connections.values()).map((info) => this.publicInfo(info));
  }

  getConnection(brokerId) {
    const info = this.connections.get(brokerId);
    return info ? this.publicInfo(info) : null;
  }

  getSubscriptions(brokerId) {
    return Array.from(this.subscriptions.get(brokerId) || []);
  }

  getTopics(brokerId, { limit = Infinity } = {}) {
    const store = this.stores.get(brokerId);
    if (!store) return { topics: [], total: 0, dropped: 0 };

    // Read-path decode cache: on large brokers most topics are idle between
    // snapshot calls (retained config, birth certificates, slow sensors), so the
    // JSON parse + type detection from the previous call is still valid. A row's
    // `count` increments on every ingest, making it a perfect version stamp:
    // cache the projected object per slot and reuse it while count is unchanged.
    const cache = this.rowCache.get(brokerId);
    const topics = store.getTopics(limit).map((row) => {
      const hit = cache?.get(row.slot);
      // A codec binding change re-decodes: the cache is also keyed on the codec table's revision.
      const codecRev = this.codecs ? this.codecs.rev : 0;
      if (hit && hit.count === row.count && hit.codecRev === codecRev) return hit.obj;
      const msg = this.buildMessage(brokerId, row, { count: false });
      const obj = {
        topic: row.topic,
        messageCount: row.count,
        lastActivity: msg.timestamp,
        lastPayloadFormat: msg.payloadFormat,
        type: msg.type,
        retain: msg.retain,
        payload: msg.payload,
        properties: msg.properties, // MQTT 5 only; undefined otherwise (dropped by JSON)
        codec: msg.codec, // payload codec that decoded it; undefined otherwise
        codecError: msg.codecError
      };
      cache?.set(row.slot, { count: row.count, codecRev, obj });
      return obj;
    });
    return { topics, total: store.topicCount(), dropped: store.dropped, capReached: store.capReached };
  }

  getMessages(brokerId, topic, limit = 50) {
    const ring = this.recent.get(brokerId) || [];
    const matches = [];
    // Walk newest→oldest so the most recent messages for the topic come first.
    for (let i = ring.length - 1; i >= 0 && matches.length < limit; i--) {
      if (ring[i].topic === topic) matches.push(ring[i]);
    }
    // The newest ring hit for a topic is already its latest value; only when the
    // topic has aged entirely out of the ring do we rebuild it from the store.
    if (matches.length === 0) {
      const row = this.stores.get(brokerId)?.getLatest(topic);
      if (row) matches.push(this.buildMessage(brokerId, row, { count: false }));
    }
    return matches.reverse();
  }

  // Sparkplug B device topology: real publishing endpoints (Group → Edge Node →
  // Device) with online/offline state and each endpoint's metric set.
  getSparkplug(brokerId) {
    const registry = this.sparkplug.get(brokerId);
    return registry ? registry.toJSON() : { groups: [], summary: { groups: 0, edgeNodes: 0, devices: 0, online: 0, lastUpdate: 0 } };
  }

  // Broker `$SYS` stats (Mosquitto/EMQX-style). Returns the raw latest values plus
  // a curated summary. Aggregate only — standard `$SYS` exposes broker health and
  // client/subscription COUNTS, not a per-client subscription map (see routes).
  getSysStats(brokerId) {
    const store = this.stores.get(brokerId);
    const sysTopics = this.sys.get(brokerId);
    if (!store || !sysTopics || sysTopics.size === 0) return { available: false, raw: {}, summary: {} };

    // O(|$SYS|): topics tracked at ingest, values read directly by slot.
    const raw = {};
    for (const topic of sysTopics) {
      const row = store.getLatest(topic);
      if (row) raw[topic] = row.buffer.toString('utf8');
    }
    if (Object.keys(raw).length === 0) return { available: false, raw: {}, summary: {} };
    const num = (t) => {
      const v = parseFloat(raw[t]);
      return Number.isFinite(v) ? v : undefined;
    };
    const summary = {
      version: raw['$SYS/broker/version'],
      uptimeSeconds: num('$SYS/broker/uptime'),
      clientsConnected: num('$SYS/broker/clients/connected') ?? num('$SYS/broker/clients/active'),
      clientsTotal: num('$SYS/broker/clients/total'),
      clientsMaximum: num('$SYS/broker/clients/maximum'),
      subscriptionsCount: num('$SYS/broker/subscriptions/count'),
      messagesReceived: num('$SYS/broker/messages/received'),
      messagesSent: num('$SYS/broker/messages/sent'),
      bytesReceived: num('$SYS/broker/bytes/received'),
      bytesSent: num('$SYS/broker/bytes/sent'),
      retainedMessages: num('$SYS/broker/retained messages/count') ?? num('$SYS/broker/messages/retained/count'),
      loadMessagesReceived1min: num('$SYS/broker/load/messages/received/1min')
    };
    return { available: true, raw, summary };
  }

  // Broker admin API config (per-client subscription source). The secret is kept
  // server-side and never echoed back.
  setBrokerAdmin(brokerId, config = {}) {
    if (!this.connections.has(brokerId)) throw new Error(`Unknown broker ${brokerId}`);
    if (!config.url) throw new Error('admin url is required');
    this.admin.set(brokerId, {
      type: config.type || 'emqx',
      url: config.url,
      apiKey: config.apiKey || '',
      apiSecret: config.apiSecret || ''
    });
    return this.getBrokerAdmin(brokerId);
  }

  getBrokerAdmin(brokerId) {
    const cfg = this.admin.get(brokerId);
    if (!cfg) return { configured: false };
    return { configured: true, type: cfg.type, url: stripUrlCredentials(cfg.url), hasKey: Boolean(cfg.apiKey) };
  }

  clearBrokerAdmin(brokerId) {
    this.admin.delete(brokerId);
    return { configured: false };
  }

  async fetchAdminPubSub(brokerId) {
    const cfg = this.admin.get(brokerId);
    if (!cfg) {
      return { configured: false, source: null, clients: [], subscriptions: [] };
    }
    const result = await brokerAdmin.fetchPubSub(cfg);
    return { configured: true, ...result };
  }

  // ---- Wildcard resolution: filters -> concrete observed topics ------------
  // A subscription filter is a query, not a destination; these methods answer
  // what a filter ACTUALLY matches against the live topic set. The trie is
  // deliberately kept off the ingest hot path: it is built lazily on first use
  // (O(topics) once) and caught up incrementally per call (O(new topics only),
  // via the store's monotonic slot -> topic array).

  getTrie(brokerId) {
    const store = this.stores.get(brokerId);
    if (!store) return null;
    let entry = this.tries.get(brokerId);
    if (entry && store.reuseOverflow) {
      // Reuse log overflowed while nobody read the trie: rebuild from scratch.
      this.tries.delete(brokerId);
      entry = null;
    }
    if (!entry) {
      // leaves: slot -> terminal node, so the flush can feed the per-node
      // activity cache (branch-silent) without re-splitting topics.
      entry = { trie: new TopicTrie(), indexedThrough: 0, leaves: [] };
      this.tries.set(brokerId, entry);
      store.reuseOverflow = false;
      store.trackReuse = true;
      store.takeReused(); // the full scan below covers every live slot
    }
    for (let slot = entry.indexedThrough; slot < store.n; slot++) {
      const topic = store.topicAt(slot);
      if (topic !== undefined) entry.leaves[slot] = entry.trie.insert(topic, slot, store.ts[slot]);
    }
    entry.indexedThrough = store.n;
    // Slots freed by eviction and reassigned to new topics since the last call.
    for (const slot of store.takeReused()) {
      const topic = store.topicAt(slot);
      if (topic !== undefined && slot < entry.indexedThrough) entry.leaves[slot] = entry.trie.insert(topic, slot, store.ts[slot]);
    }
    return entry.trie;
  }

  /**
   * Evict topics idle longer than `ttlMs`: frees their store slots and drops
   * every slot- or topic-keyed side entry (trie, type cache, read cache, MQTT 5
   * props, $SYS set). Scans at most `maxScan` slots from the broker's sweep
   * cursor, so a periodic caller sweeps a huge store incrementally. Returns the
   * number evicted. The Sparkplug registry keeps its own (bounded) topology.
   */
  evictIdleTopics(brokerId, { ttlMs = this.topicIdleTtlMs, maxScan = SWEEP_SLOTS, now = Date.now() } = {}) {
    const store = this.stores.get(brokerId);
    if (!store || !(ttlMs > 0)) return 0;
    const { evicted, cursor } = store.evictIdle(now - ttlMs, { cursor: this.sweepCursor.get(brokerId) || 0, maxScan });
    this.sweepCursor.set(brokerId, cursor);
    if (!evicted.length) return 0;
    const entry = this.tries.get(brokerId);
    const meta = this.topicMeta.get(brokerId);
    const cache = this.rowCache.get(brokerId);
    const props = this.msgProps.get(brokerId);
    const sys = this.sys.get(brokerId);
    for (const { topic, slot } of evicted) {
      if (entry) {
        entry.trie.remove(topic);
        entry.leaves[slot] = undefined;
      }
      if (meta) meta[slot] = undefined;
      cache?.delete(slot);
      props?.delete(topic);
      sys?.delete(topic);
    }
    const info = this.connections.get(brokerId);
    if (info) info.metrics.topicCount = store.topicCount();
    return evicted.length;
  }

  /** Timer body: one incremental idle sweep per broker, when a TTL is configured. */
  sweepIdleTopics() {
    if (!(this.topicIdleTtlMs > 0)) return;
    for (const brokerId of this.stores.keys()) this.evictIdleTopics(brokerId);
  }

  /**
   * Resolve subscription filters against observed topics. Filters are deduped
   * (many clients typically share a handful). Sample rows are hydrated from the
   * store (ts / retain / msgCount). Counts are exact even when samples truncate.
   */
  resolveSubscriptions(brokerId, filters, { sampleLimit = 100, rootsLimit = 50 } = {}) {
    const store = this.stores.get(brokerId);
    const trie = this.getTrie(brokerId);
    if (!store || !trie) return null;

    const unique = [...new Set((filters || []).map(String))];
    const results = [];
    for (const filter of unique) {
      const r = trie.resolve(filter, { sampleLimit, rootsLimit });
      results.push({
        ...r,
        sample: r.sample.map(({ topic, slot }) => ({
          topic,
          ts: store.ts[slot],
          retain: (store.flags[slot] & 1) === 1,
          msgCount: store.count[slot]
        }))
      });
    }
    return {
      topicTotal: store.topicCount(),
      dropped: store.dropped,
      generation: store.n,
      results
    };
  }

  /** One level of the observed topic tree (lazy drill-down for the Flows view). */
  getTopicChildren(brokerId, prefix, { limit = 500 } = {}) {
    const store = this.stores.get(brokerId);
    const trie = this.getTrie(brokerId);
    if (!store || !trie) return null;
    const out = trie.children(prefix, { limit });
    // Hydrate terminal children with liveness info from the store.
    for (const c of out.children) {
      if (c.isTopic) {
        const slot = store.index.get(c.path);
        if (slot !== undefined) {
          c.ts = store.ts[slot];
          c.retain = (store.flags[slot] & 1) === 1;
          c.msgCount = store.count[slot];
        }
      }
    }
    return out;
  }

  // ---- UNS namespace services ----------------------------------------------

  /** UNS conformance lint over the observed namespace (see unsLint.js). */
  lintNamespace(brokerId, opts = {}) {
    const trie = this.getTrie(brokerId);
    if (!trie) return null;
    return lintTrie(trie, opts);
  }

  /**
   * Namespace event feed: new-topic appearances (from the store) merged with
   * Sparkplug BIRTH/DEATH lifecycle events (from the registry), newest first.
   * Both sources are bounded rings, so this is O(events), never O(topics).
   */
  getNamespaceEvents(brokerId, { limit = 200 } = {}) {
    const store = this.stores.get(brokerId);
    if (!store) return null;
    const registry = this.sparkplug.get(brokerId);
    const merged = [...store.events, ...(registry?.events || [])];
    merged.sort((a, b) => b.ts - a.ts);
    return {
      events: merged.slice(0, limit),
      total: merged.length,
      truncated: merged.length > limit
    };
  }

  /**
   * Nested topic-tree summary for the UNS module and MCP (`uns_tree`). Depth-
   * and node-capped so a multimillion-topic broker returns a bounded skeleton:
   * every returned node carries its exact subtreeCount even when its children
   * are cut off, so nothing is silently hidden.
   */
  getUnsTree(brokerId, { depth = 4, maxNodes = 2000, prefix = '' } = {}) {
    const store = this.stores.get(brokerId);
    const trie = this.getTrie(brokerId);
    if (!store || !trie) return null;

    let root = trie.root;
    if (prefix) {
      for (const seg of String(prefix).split('/')) {
        root = root.children?.get(seg);
        if (!root) return { prefix, nodes: [], total: store.topicCount(), truncated: false };
      }
    }

    let used = 0;
    let truncated = false;
    const build = (node, path, name, d) => {
      used++;
      const out = {
        name,
        path,
        count: node.subtreeCount,
        isTopic: node.slot >= 0
      };
      if (node.slot >= 0) {
        out.ts = store.ts[node.slot];
        out.msgCount = store.count[node.slot];
      }
      if (node.children && d < depth) {
        const kids = [];
        for (const [seg, child] of node.children) {
          if (!path && seg.startsWith('$')) continue; // $SYS etc. is broker plumbing, not namespace
          if (used >= maxNodes) { truncated = true; break; }
          kids.push(build(child, path ? `${path}/${seg}` : seg, seg, d + 1));
        }
        if (kids.length) out.children = kids;
      } else if (node.children && node.children.size > 0) {
        truncated = true; // depth-cut: subtreeCount still tells the whole story
      }
      return out;
    };

    const nodes = [];
    for (const [seg, child] of root.children || []) {
      if (!prefix && seg.startsWith('$')) continue;
      if (used >= maxNodes) { truncated = true; break; }
      nodes.push(build(child, prefix ? `${prefix}/${seg}` : seg, seg, 1));
    }
    return { prefix, nodes, total: store.topicCount(), truncated };
  }

  /**
   * Newest message ts anywhere under `path` ('' = whole namespace); 0 if the
   * branch was never observed. O(depth): reads the trie's per-node activity
   * cache, which each flush feeds for the topics it drained (so it trails
   * live ingest by at most one flush interval). Used by branch-silent alerts.
   */
  branchLastActivity(brokerId, path = '') {
    const trie = this.getTrie(brokerId);
    if (!trie) return null;
    return trie.lastActivity(path);
  }

  shutdown() {
    clearInterval(this.cleanupTimer);
    clearInterval(this.statsTimer);
    clearInterval(this.batchTimer);
    clearInterval(this.publishTimer);
    clearInterval(this.sweepTimer);
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    this.publishSummary.clear();
    this.canary.shutdown();
    this.drops.clear();
    this.clients.forEach((client) => client.end(true));
    this.clients.clear();
    this.connections.clear();
    this.stores.clear();
    this.topicMeta.clear();
    this.sparkplug.clear();
    this.admin.clear();
    this.tries.clear();
    this.sys.clear();
    this.recent.clear();
    this.msgProps.clear();
    this.rowCache.clear();
  }
}

module.exports = MqttManager;
