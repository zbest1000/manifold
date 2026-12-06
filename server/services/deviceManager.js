'use strict';

const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { DriverSupervisor } = require('./driverSupervisor');
const egressGuard = require('./egressGuard');
const outboundProxy = require('./outboundProxy');
const { compiledView } = require('./mqttMatch');
const profilesModel = require('./deviceProfiles');
const { hostIdentity, secretRequiredMessage } = require('./endpointIdentity');

/**
 * Device manager: the main-process side of the southbound drivers
 * (docs/design/driver-contract.md). It owns device configuration, validates
 * it with each driver's pure validators, applies the egress guard, feeds the
 * desired device set to the DriverSupervisor (which runs the drivers in child
 * processes), keeps the latest value per tag, and exposes the normalized
 * tag-source events TagBindings consumes:
 *
 *   'sample'       { sourceType:'device', sourceId, address:<tagKey>, v, type, q, qReason?, tRead }
 *   'batch-end'    { sourceType:'device', sourceId }   after every supervisor samples batch
 *                  (one poll-group cycle), so object-per-asset bindings publish one object
 *   'source-state' { sourceType:'device', sourceId, state:'online'|'offline', reason }
 *
 * Device profiles (`deviceProfiles` collection, see ./deviceProfiles.js): a
 * device may reference { profileId, params }; everything downstream (drivers,
 * bindings, GET /api/devices) sees the EFFECTIVE device - profile tags with
 * params substituted plus the device's own ad-hoc tags. The stored device keeps
 * only its own tags, so editing a profile re-applies to every instance at once
 * (saveProfile validates every instance first and rejects the edit otherwise).
 *
 * Drivers are read-only; nothing here can write to a device.
 */

const DRIVER_MODULES = {
  'modbus-tcp': path.join(__dirname, '..', 'drivers', 'modbus', 'index.js'),
  s7: path.join(__dirname, '..', 'drivers', 's7', 'index.js'),
  'ethernet-ip': path.join(__dirname, '..', 'drivers', 'eip', 'index.js'),
  'http-json': path.join(__dirname, '..', 'drivers', 'httpjson', 'index.js'),
  mtconnect: path.join(__dirname, '..', 'drivers', 'mtconnect', 'index.js'),
  'bacnet-ip': path.join(__dirname, '..', 'drivers', 'bacnet', 'index.js'),
  coap: path.join(__dirname, '..', 'drivers', 'coap', 'index.js'),
  snmp: path.join(__dirname, '..', 'drivers', 'snmp', 'index.js'),
  // WebSocket bridge drivers (subscription; see drivers/common/wsClient.js)
  'matter-server': path.join(__dirname, '..', 'drivers', 'matterserver', 'index.js'),
  'zwave-js': path.join(__dirname, '..', 'drivers', 'zwavejs', 'index.js')
};

const MAX_TAGS_PER_DEVICE = 20000;
const MAX_BULK_DEVICES = 200;
const MIN_INTERVAL_MS = 100;
const KEY_RE = /^[A-Za-z0-9_.\-:[\]]{1,128}$/;
const VALUE_FLUSH_MS = 250;

const MAX_META_TEXT = 512;

// A hostname device is re-resolved and re-checked this often while it runs, so a name that
// later points at a blocked address takes the device offline instead of staying connected.
const REBIND_CHECK_MS = 30_000;

// Drivers that speak HTTP or WebSocket to a URL: with an outbound proxy (MANIFOLD_PROXY) a device
// of these on a public address is reached through a CONNECT tunnel. Fieldbus TCP and UDP drivers
// always connect directly.
const PROXY_PROTOCOLS = new Set(['http-json', 'mtconnect', 'matter-server', 'zwave-js']);

// Fields the store or the main process own; they never come from a client and never reach a driver.
const BOOKKEEPING_KEYS = ['rev', 'updatedAt', 'pinned'];
/**
 * `limits` with every unset field (absent, null or '') taken from the driver's descriptor
 * (`describe().limits`). Fields the device sets are kept as they are; the driver validates them.
 */
function withDefaultLimits(desc, limits) {
  const own = limits && typeof limits === 'object' && !Array.isArray(limits) ? limits : {};
  const out = { ...(desc && desc.limits && typeof desc.limits === 'object' ? desc.limits : {}) };
  for (const [k, v] of Object.entries(own)) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out;
}

function runtimeDevice(device) {
  const { rev: _r, updatedAt: _u, pinned: _p, ...rest } = device;
  return rest;
}

/** Control characters and bidirectional overrides (C0/C1, U+202A-202E, U+2066-2069). */
function hasUnsafeNameChar(text) {
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}

class DeviceValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'DeviceValidationError';
    this.details = details;
  }
}

/** A stored secret would follow an endpoint change: it must be entered again (HTTP 400 secret-required). */
class SecretRequiredError extends DeviceValidationError {
  constructor(field) {
    super(secretRequiredMessage(field));
    this.code = 'secret-required';
    this.field = field;
  }
}

/** A delete refused because other objects depend on it (HTTP 409). */
class DeviceConflictError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'DeviceConflictError';
    this.details = details;
  }
}

/** Mapping metadata on a tag (unit, description, property, range) -> error string or null. */
function tagMetaError(tag) {
  for (const f of ['unit', 'description', 'property']) {
    if (tag[f] === undefined || tag[f] === null || tag[f] === '') continue;
    if (typeof tag[f] !== 'string' || tag[f].length > MAX_META_TEXT) return `${f} must be a string of at most ${MAX_META_TEXT} characters`;
  }
  if (typeof tag.property === 'string' && tag.property) {
    if (/[+#]/.test(tag.property)) return 'property must not contain MQTT wildcards (+ #)';
    if (tag.property.startsWith('$')) return 'property must not start with $';
  }
  if (tag.range !== undefined && tag.range !== null) {
    const r = tag.range;
    if (typeof r !== 'object' || !Number.isFinite(Number(r.min)) || !Number.isFinite(Number(r.max)) || Number(r.min) >= Number(r.max)) {
      return 'range must be { min, max } with finite numbers and min < max';
    }
  }
  return null;
}

function checkPollGroups(input) {
  const pollGroups = input.map((g) => ({ id: String(g?.id || '').trim(), intervalMs: Number(g?.intervalMs) }));
  const groupIds = new Set();
  for (const g of pollGroups) {
    if (!KEY_RE.test(g.id)) throw new DeviceValidationError(`poll group id "${g.id}" is invalid`);
    if (groupIds.has(g.id)) throw new DeviceValidationError(`duplicate poll group "${g.id}"`);
    if (!Number.isFinite(g.intervalMs) || g.intervalMs < MIN_INTERVAL_MS) {
      throw new DeviceValidationError(`poll group "${g.id}": intervalMs must be at least ${MIN_INTERVAL_MS}`);
    }
    groupIds.add(g.id);
  }
  return pollGroups;
}

// Device secrets (HTTP passwords and tokens, SNMP community and v3 passwords, ...), ONE rule for
// every driver: a secret is a descriptor field of type `password` (plus any name a driver lists in
// `describe().secretFields`). It is stored with the device and passed to the driver process, but
// every answer of this manager carries a stored secret as `null` (no secret stored: the field is
// absent), so list/save/bulk/instantiate and the 409 conflict body never contain one. An edit that
// leaves a secret absent, null or blank keeps the stored value (same protocol only), and a secret
// the driver says is not in use (`activeSecretFields`, e.g. a token left over after switching to
// basic authentication, or a community after switching to SNMPv3) is dropped.
const hasValue = (v) => v !== undefined && v !== null && v !== '';

function maskSecrets(device, fields) {
  if (!fields.length) return device;
  const out = { ...device };
  for (const f of fields) if (hasValue(out[f])) out[f] = null;
  return out;
}

function loadDrivers(modules) {
  const out = {};
  for (const [protocol, file] of Object.entries(modules)) {
    try {
      out[protocol] = { file, mod: require(file) };
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error; // a driver that is not shipped yet is simply absent
    }
  }
  return out;
}

class DeviceManager extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} deps.profiles profile store with the `devices` collection
   * @param {object} [deps.io] socket.io server for UI updates
   * @param {object} [deps.driverModules] protocol -> absolute module path (tests)
   * @param {object} [deps.supervisorOptions] passed to DriverSupervisor
   * @param {(host:string)=>Promise<void>} [deps.guard] egress check override (tests)
   */
  constructor({ profiles, io = null, driverModules = DRIVER_MODULES, supervisorOptions = {}, guard = null, lookup = null, rebindCheckMs = REBIND_CHECK_MS, proxyRouter = null }) {
    super();
    this.type = 'device';
    this.profiles = profiles;
    this.io = io;
    this.drivers = loadDrivers(driverModules);
    this.lookup = lookup; // dns.promises.lookup-compatible resolver (tests flip its answers)
    this.proxyRouter = proxyRouter; // outbound proxy router (tests); null = the process-wide one
    this.rebindCheckMs = rebindCheckMs;
    this._rebindTimer = null;
    this._applyChain = Promise.resolve();
    this._pins = new Map(); // deviceId -> last validated address list (kept while the SET is unchanged)
    // The guard resolves the name, checks EVERY address and returns the validated list.
    this.guard = guard || ((host) => this._guardTarget(host));
    this.values = new Map(); // deviceId -> Map(tagKey -> { v, type, q, qReason, tRead })
    this.states = new Map(); // deviceId -> { state, phase, reason, since }
    this.errors = new Map(); // deviceId -> last configuration/guard error
    this._dirty = new Map(); // deviceId -> Set(tagKey) pending socket flush
    this._reliable = new Set(); // deviceIds whose pending flush carries a quality change
    this._flushTimer = null;
    this.started = false;
    // deviceId -> { device: effective device, errors }, rebuilt on profile-store revision.
    this.effective = compiledView(profiles, () => {
      const out = new Map();
      for (const d of this.profiles.listIn('devices')) {
        const profile = d.profileId ? this.profiles.getIn('deviceProfiles', d.profileId) : null;
        out.set(d.id, profilesModel.effectiveDevice(d, profile));
      }
      return out;
    });

    this.supervisor = new DriverSupervisor({
      drivers: Object.fromEntries(Object.entries(this.drivers).map(([p, d]) => [p, d.file])),
      // Called by the supervisor whenever it is about to (re)start a driver host: resolve and
      // validate again, so a restart never reconnects on the strength of an old check.
      revalidate: (device) => this._revalidate(device),
      ...supervisorOptions
    });
    this.supervisor.on('samples', (batch) => this._onSamples(batch));
    this.supervisor.on('device-state', (evt) => this._onState(evt));
    this.supervisor.on('device-error', (evt) => {
      if (evt?.deviceId) this.errors.set(evt.deviceId, evt.error || 'device error');
      this.io?.emit('devices-changed');
    });
    this.supervisor.on('host-state', () => this.io?.emit('devices-changed'));
  }

  // ---- tag-source adapter contract (TagBindings) ---------------------------

  /** Polled devices need no per-tag monitor; reject tags the device does not define. */
  async ensureMonitored(deviceId, tagKey) {
    const device = this.effectiveDevice(deviceId);
    if (!device) throw new Error(`device ${deviceId} not found`);
    if (!(device.tags || []).some((t) => t.key === tagKey)) {
      throw new Error(`device ${device.name || deviceId} has no tag "${tagKey}"`);
    }
  }

  /** Effective device (profile tags + ad-hoc tags), or null. */
  effectiveDevice(id) {
    return this.effective().get(id)?.device || null;
  }

  /** Effective tags of a device ([] when unknown). */
  effectiveTags(id) {
    return this.effectiveDevice(id)?.tags || [];
  }

  // ---- lifecycle -------------------------------------------------------------

  async start() {
    if (this.started) return;
    this.started = true;
    if (this.rebindCheckMs > 0) {
      this._rebindTimer = setInterval(() => this._periodicCheck(), this.rebindCheckMs);
      this._rebindTimer.unref?.();
    }
    await this.apply();
  }

  /** Re-resolve hostname devices; apply() restarts a device whose addresses changed and parks one that is now blocked. */
  async _periodicCheck() {
    if (!this.started) return;
    const hasName = this.profiles.listIn('devices').some((d) => d.enabled !== false && !net.isIP(String(d.host || '')));
    if (!hasName) return;
    try {
      await this.apply();
    } catch (error) {
      console.warn(`devices: periodic target re-check failed: ${error.message}`);
    }
  }

  async stop() {
    this.started = false;
    clearInterval(this._rebindTimer);
    this._rebindTimer = null;
    if (this._flushTimer) clearTimeout(this._flushTimer);
    this._flushTimer = null;
    await this.supervisor.shutdown();
  }

  /** Push the stored device set to the supervisor (guarded hosts only). Serialised: overlapping calls run one after another. */
  apply() {
    const run = () => this._applyOnce();
    this._applyChain = this._applyChain.then(run, run);
    return this._applyChain;
  }

  /**
   * `device` plus the validated addresses its driver must connect to. The list keeps its previous
   * array while the SET of addresses is unchanged, so a re-check that finds nothing new does not
   * restart a healthy device. IPv4 first: the driver connects to one address, and an IPv6 record
   * that is unreachable must not shadow a working IPv4 one. A literal IP carries no pin.
   */
  _pinned(device, target) {
    // A device stored before its driver declared limits still runs with the driver's defaults.
    const base = runtimeDevice({ ...device, limits: withDefaultLimits(this.drivers[device.protocol]?.mod?.describe?.(), device.limits) });
    const addresses = Array.isArray(target) ? target : target?.addresses;
    // Through the outbound proxy: the driver opens a CONNECT tunnel to the configured name or
    // address (already checked by _target); there is no address to pin.
    if (target && target.proxy === true) {
      this._pins.delete(device.id);
      return { ...base, pinned: { addresses: [], proxy: true } };
    }
    if (!Array.isArray(addresses) || !addresses.length || net.isIP(String(device.host))) {
      this._pins.delete(device.id);
      return base;
    }
    const prev = this._pins.get(device.id);
    const same = prev && prev.length === addresses.length && addresses.every((a) => prev.includes(a));
    const list = same ? prev : [...addresses].sort((a, b) => (net.isIPv4(b) ? 1 : 0) - (net.isIPv4(a) ? 1 : 0));
    this._pins.set(device.id, list);
    return { ...base, pinned: { addresses: list } };
  }

  /** Supervisor hook: re-validate one device before its host (re)starts. Throws when the name is now blocked. */
  async _revalidate(device) {
    return this._pinned(device, await this._target(device));
  }

  async _applyOnce() {
    if (!this.started) return;
    const desired = [];
    const known = new Set();
    for (const [id, eff] of this.effective()) {
      const device = eff.device;
      known.add(id);
      if (device.enabled === false) continue;
      if (eff.errors.length) {
        const reason = `configuration: ${eff.errors[0].error}`;
        this.errors.set(id, reason);
        this._onState({ deviceId: id, state: 'offline', phase: 'stopped', reason, since: Date.now() });
        continue;
      }
      try {
        const target = await this._target(device);
        this.errors.delete(device.id);
        desired.push(this._pinned(device, target));
      } catch (error) {
        this._pins.delete(device.id);
        this.errors.set(device.id, error.message);
        this._onState({ deviceId: device.id, state: 'offline', phase: 'stopped', reason: error.message, since: Date.now() });
      }
    }
    for (const id of [...this.values.keys()]) if (!known.has(id)) this.values.delete(id);
    for (const id of [...this.states.keys()]) if (!known.has(id)) this.states.delete(id);
    for (const id of [...this.errors.keys()]) if (!known.has(id)) this.errors.delete(id);
    for (const id of [...this._pins.keys()]) if (!known.has(id)) this._pins.delete(id);
    this.supervisor.setDevices(desired);
    this.io?.emit('devices-changed');
  }

  /**
   * Device targets pass the egress guard. Loopback is refused unless
   * MANIFOLD_ALLOW_LOOPBACK_DEVICES=1 (local simulators); private ranges need
   * MANIFOLD_ALLOW_PRIVATE_TARGETS=1; metadata ranges are always refused.
   * Resolves to the validated address list; the drivers connect to THAT address (see _pinned),
   * so the name is never resolved a second time by a driver in the host process.
   */
  /**
   * Where a device's driver connects: { addresses, proxy }. Without an outbound proxy, or for a
   * driver that cannot be tunnelled, this is the guard. With one, a URL device goes through the
   * proxy when its address is public or its name does not resolve here; the guard's address
   * policy is applied to a literal and to every resolved address before that decision, and
   * loopback, private and no-proxy targets stay direct and pinned.
   */
  async _target(device) {
    const router = this.proxyRouter || outboundProxy.router();
    if (router.enabled && PROXY_PROTOCOLS.has(device.protocol)) {
      const decision = await router.route(device.host, {
        check: (address) => {
          if (!egressGuard.isAllowedAddress(address, { device: true })) {
            const cls = egressGuard.classifyAddress(address);
            throw new egressGuard.EgressBlockedError(`${device.host}${address === device.host ? '' : ` (${address})`}`, cls === 'private' ? 'private/internal address' : 'loopback/link-local/reserved address', 'device');
          }
        }
      });
      if (decision.via === 'proxy') return { addresses: [], proxy: true };
    }
    return { addresses: await this.guard(device.host), proxy: false };
  }

  async _guardTarget(host) {
    return egressGuard.assertAllowedDeviceTarget(host, { purpose: 'device', lookup: this.lookup || undefined });
  }

  // ---- configuration ---------------------------------------------------------

  _secretFields(protocol) {
    const mod = this.drivers[protocol]?.mod;
    const d = mod && mod.describe ? mod.describe() : {};
    const out = new Set(Array.isArray(d.secretFields) ? d.secretFields : []);
    // Top-level device fields only: that is where credentials live (options hold protocol tuning).
    for (const f of d.deviceFields || []) if (f && f.type === 'password') out.add(f.name ?? f.key);
    return [...out];
  }

  /** An edit that leaves a secret absent, null or blank keeps the stored one; never across a protocol change. */
  _keepStoredSecrets(input, id) {
    return this._withStoredSecrets(input, id).input;
  }

  /**
   * _keepStoredSecrets plus the names of the fields it filled in from the store (`kept`) and the
   * stored device (`stored`), so the caller can refuse the edit when the endpoint moved.
   */
  _withStoredSecrets(input, id) {
    const d = input || {};
    const stored = id ? this.profiles.getIn('devices', id) : null;
    if (!stored || (d.protocol !== undefined && d.protocol !== stored.protocol)) return { input: d, kept: [], stored: null };
    const fields = this._secretFields(stored.protocol);
    if (!fields.length) return { input: d, kept: [], stored };
    const out = { ...d };
    const kept = [];
    for (const f of fields) {
      if (!hasValue(out[f]) && hasValue(stored[f])) {
        out[f] = stored[f];
        kept.push(f);
      }
    }
    return { input: out, kept, stored };
  }

  /** scheme://host:port the driver connects to (scheme: the URL drivers' field, else the protocol). */
  _endpoint(device) {
    const mod = this.drivers[device.protocol]?.mod;
    const d = mod && mod.describe ? mod.describe() : {};
    const schemeField = (d.deviceFields || []).find((f) => f && (f.name ?? f.key) === 'scheme');
    const scheme = device.scheme ?? schemeField?.default ?? '';
    return `${device.protocol}|${hostIdentity(scheme, device.host, device.port, d.defaultPort)}`;
  }

  /**
   * Normalize an edit of a stored device. A secret left blank keeps the stored one only while the
   * endpoint (protocol, scheme, host, port) is unchanged; when it moved, every kept secret the
   * driver would still use must be entered again (SecretRequiredError, HTTP 400 secret-required).
   */
  _normalizeEdit(input, id, extra = {}) {
    const { input: withSecrets, kept, stored } = this._withStoredSecrets(input, id);
    const device = this.normalize({ ...withSecrets, ...extra }, id || input?.id || 'test');
    if (stored && kept.length && this._endpoint(device) !== this._endpoint(stored)) {
      const missing = kept.find((f) => hasValue(device[f]));
      if (missing) throw new SecretRequiredError(missing);
    }
    return device;
  }

  _maskDevice(device) {
    return device ? maskSecrets(device, this._secretFields(device.protocol)) : device;
  }

  /** Driver descriptors in the one shape the UI renders forms from. */
  protocols() {
    const TYPES = { integer: 'number', number: 'number', select: 'select', boolean: 'boolean', password: 'password' };
    const field = (f) => ({
      ...f,
      name: f.name ?? f.key,
      label: f.label || f.name || f.key,
      type: TYPES[f.type] || 'text' // tsap, string, ... render as text inputs
    });
    // A "presets" entry is not an input: it becomes descriptor.presets,
    // one-click value sets such as the S7 rack/slot per CPU family.
    const split = (fields = []) => ({
      fields: fields.filter((f) => f.type !== 'presets').map(field),
      presets: fields.filter((f) => f.type === 'presets').flatMap((f) => f.presets || [])
    });
    return Object.entries(this.drivers).map(([id, { mod }]) => {
      const d = mod.describe ? mod.describe() : {};
      return {
        ...d,
        id,
        label: d.label || id,
        experimental: Boolean(d.experimental),
        capabilities: { browse: false, subscribe: false, maxInFlight: 1, ...(d.capabilities || {}) },
        deviceFields: split(d.deviceFields).fields,
        optionFields: split(d.optionFields).fields,
        presets: split(d.deviceFields).presets,
        // Always plain names; per-type details (size, needs a length) separately.
        tagTypes: (d.tagTypes || []).map((t) => (typeof t === 'string' ? t : t.name)),
        tagTypeInfo: Object.fromEntries((d.tagTypes || []).filter((t) => t && typeof t === 'object').map((t) => [t.name, t])),
        tagTypeOptional: Boolean(d.tagTypeOptional)
      };
    });
  }

  /** Per-tag validation with the driver's pure validator. */
  validateTags(protocol, options, tags) {
    const driver = this.drivers[protocol];
    if (!driver) throw new DeviceValidationError(`unknown protocol "${protocol}"`);
    const seen = new Set();
    return (Array.isArray(tags) ? tags : []).map((tag) => {
      const key = tag?.key;
      if (typeof key !== 'string' || !KEY_RE.test(key)) {
        return { key: key ?? null, ok: false, error: 'key must be 1-128 characters of A-Z a-z 0-9 _ . - : [ ]' };
      }
      if (seen.has(key)) return { key, ok: false, error: 'duplicate key' };
      seen.add(key);
      try {
        const metaError = tagMetaError(tag);
      if (metaError) return { key, ok: false, error: metaError };
      const r = driver.mod.validateTag ? driver.mod.validateTag(tag, options || {}) : { ok: true };
        return r.ok ? { key, ok: true, normalized: r.normalized } : { key, ok: false, error: r.error };
      } catch (error) {
        return { key, ok: false, error: error.message };
      }
    });
  }

  /**
   * Normalize and validate a device config; throws DeviceValidationError.
   * `profileOverride` validates against a profile that is not stored yet
   * (profile edits check every instance before saving).
   */
  normalize(input, id, { profileOverride } = {}) {
    const d = input || {};
    let profile = null;
    if (d.profileId !== undefined && d.profileId !== null && d.profileId !== '') {
      profile = profileOverride && profileOverride.id === d.profileId ? profileOverride : this.profiles.getIn('deviceProfiles', d.profileId);
      if (!profile) throw new DeviceValidationError(`device profile "${d.profileId}" not found`);
      if (d.protocol && d.protocol !== profile.protocol) {
        throw new DeviceValidationError(`protocol "${d.protocol}" does not match the profile's "${profile.protocol}"`);
      }
    }
    const protocol = profile ? profile.protocol : d.protocol;
    const driver = this.drivers[protocol];
    if (!driver) throw new DeviceValidationError(`protocol must be one of: ${Object.keys(this.drivers).join(', ')}`);
    // Names appear in lists, binding labels and prompts: control characters and bidirectional overrides
    // (which can make one name read as another) have no business in them.
    if (d.name !== undefined && d.name !== null && hasUnsafeNameChar(String(d.name))) {
      throw new DeviceValidationError('name must not contain control or text-direction override characters');
    }
    // A driver may explain a refused host form better than the generic rule (CoAP: coaps:// is not supported).
    const hostProblem = typeof d.host === 'string' && typeof driver.mod.checkHost === 'function' ? driver.mod.checkHost(d.host) : null;
    if (hostProblem) throw new DeviceValidationError(hostProblem);
    if (typeof d.host !== 'string' || !d.host.trim() || /[\s/]/.test(d.host)) {
      throw new DeviceValidationError('host is required (hostname or IP address, no scheme)');
    }
    const desc = driver.mod.describe ? driver.mod.describe() : {};
    const port = d.port === undefined || d.port === null || d.port === '' ? desc.defaultPort : Number(d.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DeviceValidationError('port must be 1-65535');

    // A profile instance stores only its own poll groups (may be none: the profile's apply).
    const rawGroups = Array.isArray(d.pollGroups) && d.pollGroups.length ? d.pollGroups : profile ? [] : [{ id: 'default', intervalMs: 1000 }];
    const pollGroups = checkPollGroups(rawGroups);

    const tags = profile ? profilesModel.ownTags(d.tags) : Array.isArray(d.tags) ? d.tags : [];
    const options = d.options && typeof d.options === 'object' ? d.options : {};
    const params = d.params && typeof d.params === 'object' && !Array.isArray(d.params) ? d.params : undefined;

    // Protocol-specific top-level fields (unitId, rack, slot, ...) pass through;
    // the driver validates them again when it is created in the host process.
    const { status: _status, ownTags: _own, paramValues: _pv, profileErrors: _pe, ...withBookkeeping } = d;
    // rev/updatedAt belong to the store; `pinned` to the main process. A client can set none of them.
    const rest = Object.fromEntries(Object.entries(withBookkeeping).filter(([k]) => !BOOKKEEPING_KEYS.includes(k)));
    const device = {
      ...rest,
      id: id || d.id || randomUUID(),
      name: String(d.name || d.host).slice(0, 120),
      protocol,
      enabled: d.enabled !== false,
      host: d.host.trim(),
      port,
      options,
      // Unset limits take the driver's declared defaults (a CoAP retransmission or a BACnet APDU
      // timeout x retries needs longer than the runtime's generic request deadline).
      limits: withDefaultLimits(desc, d.limits),
      pollGroups,
      tags
    };
    if (profile) {
      device.profileId = profile.id;
      device.params = params || {};
    } else {
      delete device.profileId;
      delete device.params;
    }

    // Validate what the driver will actually run: the effective device.
    const { device: eff, errors } = profilesModel.effectiveDevice(device, profile);
    const details = errors.map((e) => ({ key: e.key ?? null, error: e.error }));
    if (eff.tags.length > MAX_TAGS_PER_DEVICE) throw new DeviceValidationError(`at most ${MAX_TAGS_PER_DEVICE} tags per device`);
    if (profile) checkPollGroups(eff.pollGroups);
    const groupIds = new Set(eff.pollGroups.map((g) => g.id));
    for (const r of this.validateTags(protocol, eff.options, eff.tags)) {
      if (!r.ok && !details.some((x) => x.key === r.key && x.error === r.error)) details.push({ key: r.key, error: r.error });
    }
    for (const tag of eff.tags) {
      if (tag?.pollGroup && !groupIds.has(tag.pollGroup)) {
        details.push({ key: tag.key ?? null, error: `unknown poll group "${tag.pollGroup}"` });
      }
    }
    if (details.length) throw new DeviceValidationError(`${details.length} invalid tag(s)`, details);
    // Device-level settings (options, limits, rack/slot, ...) are only checked by the driver itself.
    // Constructing it does no I/O (the connection is lazy); a throw here means "this device could never
    // run", which must fail the save instead of surfacing later as a device stuck offline.
    try {
      const probe = driver.mod.createDriver(eff);
      Promise.resolve(probe?.close?.()).catch(() => {});
    } catch (error) {
      const own = Array.isArray(error.details) ? error.details.filter((x) => !x.key).map((x) => x.error) : [];
      throw new DeviceValidationError(own.length ? own.join('; ') : error.message);
    }
    // A secret the driver does not use with the chosen settings is not kept.
    const active = driver.mod.activeSecretFields ? driver.mod.activeSecretFields(device) : null;
    if (active) for (const f of this._secretFields(protocol)) if (!active.includes(f)) delete device[f];
    return device;
  }

  // ---- device profiles ---------------------------------------------------------

  listProfiles() {
    const instances = new Map();
    for (const d of this.profiles.listIn('devices')) {
      if (!d.profileId) continue;
      if (!instances.has(d.profileId)) instances.set(d.profileId, []);
      instances.get(d.profileId).push({ id: d.id, name: d.name });
    }
    return this.profiles.listIn('deviceProfiles').map((p) => ({ ...p, instances: instances.get(p.id) || [] }));
  }

  instancesOf(profileId) {
    return this.profiles.listIn('devices').filter((d) => d.profileId === profileId);
  }

  /** Normalize a profile; static checks only (instances are checked in saveProfile). */
  normalizeProfile(input, id) {
    const p = input || {};
    const driver = this.drivers[p.protocol];
    if (!driver) throw new DeviceValidationError(`protocol must be one of: ${Object.keys(this.drivers).join(', ')}`);
    const paramError = profilesModel.validateParamDecls(p.params);
    if (paramError) throw new DeviceValidationError(paramError);
    const params = (p.params || []).map((x) => ({
      name: x.name,
      ...(x.default !== undefined && x.default !== null && x.default !== '' ? { default: x.default } : {}),
      ...(x.description ? { description: String(x.description).slice(0, MAX_META_TEXT) } : {})
    }));
    const pollGroups = checkPollGroups(Array.isArray(p.pollGroups) && p.pollGroups.length ? p.pollGroups : [{ id: 'default', intervalMs: 1000 }]);
    const tags = profilesModel.ownTags(p.tags).map(({ origin: _o, ...t }) => t);
    if (tags.length > MAX_TAGS_PER_DEVICE) throw new DeviceValidationError(`at most ${MAX_TAGS_PER_DEVICE} tags per profile`);
    const options = p.options && typeof p.options === 'object' ? p.options : {};
    const declared = new Set(params.map((x) => x.name));
    const defaults = Object.fromEntries(params.filter((x) => x.default !== undefined).map((x) => [x.name, x.default]));
    const details = [];
    const groupIds = new Set(pollGroups.map((g) => g.id));
    const seenKeys = new Set();
    // Tags whose placeholders all have defaults are validated with the driver now;
    // the rest are validated per instance (saveProfile / device save).
    const checkable = [];
    for (const t of tags) {
      if (!t || typeof t.key !== 'string' || !t.key) {
        details.push({ key: t?.key ?? null, error: 'key is required' });
        continue;
      }
      if (seenKeys.has(t.key)) {
        details.push({ key: t.key, error: 'duplicate key' });
        continue;
      }
      seenKeys.add(t.key);
      const used = new Set();
      for (const f of ['key', 'address', 'property']) for (const n of profilesModel.placeholders(t[f])) used.add(n);
      const unknown = [...used].filter((n) => !declared.has(n));
      if (unknown.length) {
        details.push({ key: t.key, error: `undeclared parameter(s): ${unknown.map((n) => `{${n}}`).join(', ')}` });
        continue;
      }
      if (t.pollGroup && !groupIds.has(t.pollGroup)) details.push({ key: t.key, error: `unknown poll group "${t.pollGroup}"` });
      if ([...used].every((n) => Object.hasOwn(defaults, n))) checkable.push(t);
    }
    if (checkable.length) {
      const { tags: expanded } = profilesModel.expandProfileTags({ tags: checkable }, defaults);
      for (const r of this.validateTags(p.protocol, options, expanded)) if (!r.ok) details.push({ key: r.key, error: r.error });
    }
    if (details.length) throw new DeviceValidationError(`${details.length} invalid profile tag(s)`, details);
    return {
      id: id || p.id || randomUUID(),
      name: String(p.name || 'Profile').slice(0, 120),
      protocol: p.protocol,
      ...(p.description ? { description: String(p.description).slice(0, MAX_META_TEXT) } : {}),
      options,
      pollGroups,
      params,
      tags
    };
  }

  /**
   * Create or edit a profile. An edit is applied to every instance at once: all
   * instances are validated against the new profile first, and if any would
   * become invalid nothing is stored and the per-instance errors are returned.
   */
  async saveProfile(input, id, { expectRev } = {}) {
    if (id) this.profiles.assertRev?.('deviceProfiles', id, expectRev);
    const profile = this.normalizeProfile(input, id);
    const failures = [];
    for (const d of this.instancesOf(profile.id)) {
      try {
        this.normalize(d, d.id, { profileOverride: profile });
      } catch (error) {
        failures.push({ deviceId: d.id, name: d.name, error: error.message, details: error.details });
      }
    }
    if (failures.length) {
      throw new DeviceValidationError(`profile change would invalidate ${failures.length} device instance(s); nothing was saved`, failures);
    }
    const saved = this.profiles.upsertIn('deviceProfiles', profile.id, profile, { expectRev });
    await this.apply();
    return saved;
  }

  async removeProfile(id) {
    if (!this.profiles.getIn('deviceProfiles', id)) return false;
    const used = this.instancesOf(id);
    if (used.length) {
      throw new DeviceConflictError(
        `Profile is used by ${used.length} device(s): ${used.slice(0, 10).map((d) => d.name || d.id).join(', ')}. Delete them first.`,
        used.map((d) => ({ id: d.id, name: d.name }))
      );
    }
    this.profiles.removeIn('deviceProfiles', id);
    return true;
  }

  /** Create a device from a profile: body { name, host, port?, params, ...protocol fields }. */
  async instantiate(profileId, body) {
    if (!this.profiles.getIn('deviceProfiles', profileId)) throw new DeviceValidationError('device profile not found');
    const { id: _ignored, tags, ...rest } = body || {};
    return this.save({ ...rest, tags: Array.isArray(tags) ? tags : [], profileId });
  }

  /** Devices with their EFFECTIVE tags (profile + ad-hoc); `ownTags` lists the ad-hoc ones of a profile instance. */
  list() {
    const status = this.supervisor.getStatus();
    const eff = this.effective();
    return this.profiles.listIn('devices').map((device) => {
      const e = eff.get(device.id);
      const tags = e ? e.device.tags : device.tags || [];
      const out = { ...this._maskDevice(device), tags, status: this.statusOf({ ...device, tags }, status) };
      if (device.profileId) {
        out.ownTags = device.tags || [];
        out.profileErrors = e?.errors || [];
      }
      return out;
    });
  }

  statusOf(device, status = this.supervisor.getStatus()) {
    const live = status.devices?.[device.id] || {};
    const state = this.states.get(device.id) || {};
    const error = this.errors.get(device.id);
    if (device.enabled === false) return { state: 'offline', phase: 'stopped', reason: 'disabled', tagCount: (device.tags || []).length };
    return {
      state: 'offline',
      phase: 'connecting',
      ...live,
      ...state,
      lastError: error || live.lastError || null,
      addresses: this._pins.get(device.id) || null, // validated address(es) the driver connects to (hostname devices only)
      tagCount: (device.tags || []).length
    };
  }

  hosts() {
    return this.supervisor.getStatus().hosts || {};
  }

  /** Restart a parked driver host (crash loop). False when it is not parked. */
  resumeHost(hostId) {
    const ok = this.supervisor.unpark(hostId);
    if (ok) this.io?.emit('devices-changed');
    return ok;
  }

  async save(input, id, { expectRev } = {}) {
    if (id) this.profiles.assertRev?.('devices', id, expectRev); // a stale edit is refused before anything else
    const device = id ? this._normalizeEdit(input, id) : this.normalize(input, id);
    await this._target(device); // refuse to store an unreachable-by-policy target
    const clash = this.profiles.listIn('devices').find((d) => d.id !== device.id && d.name === device.name);
    if (clash) throw new DeviceValidationError(`name "${device.name}" is already used by another device; pick a different name`);
    const saved = this.profiles.upsertIn('devices', device.id, device, { expectRev });
    await this.apply();
    return this._maskDevice(saved);
  }

  /**
   * Create several devices all-or-nothing. EVERY row is validated first (config, egress policy,
   * name unique within the batch and against stored devices); if any row fails nothing is
   * stored and the per-row errors come back as a DeviceValidationError whose `details` is
   * [{ index, name, error, details }]. Rows may carry `profileId` (or take `defaults.profileId`).
   */
  async saveBulk(rows, defaults = {}) {
    if (!Array.isArray(rows) || !rows.length) throw new DeviceValidationError('devices must be a non-empty array');
    if (rows.length > MAX_BULK_DEVICES) throw new DeviceValidationError(`at most ${MAX_BULK_DEVICES} devices per request`);
    const taken = new Set(this.profiles.listIn('devices').map((d) => String(d.name)));
    const failures = [];
    const devices = [];
    for (let index = 0; index < rows.length; index++) {
      const { id: _ignored, ...row } = rows[index] && typeof rows[index] === 'object' ? rows[index] : {};
      const input = { ...row, ...(row.profileId || !defaults.profileId ? {} : { profileId: defaults.profileId }) };
      try {
        const device = this.normalize(input);
        await this._target(device);
        if (taken.has(device.name)) throw new DeviceValidationError(`name "${device.name}" is already used by another device`);
        taken.add(device.name);
        devices.push(device);
      } catch (error) {
        const known = error instanceof DeviceValidationError || error?.name === 'EgressBlockedError';
        failures.push({ index, name: input.name ?? null, error: error.message, details: known ? error.details : undefined });
      }
    }
    if (failures.length) {
      throw new DeviceValidationError(`${failures.length} of ${rows.length} device(s) are invalid; nothing was created`, failures);
    }
    const stored = [];
    try {
      for (const d of devices) stored.push(this.profiles.upsertIn('devices', d.id, d));
    } catch (error) {
      for (const d of stored) this.profiles.removeIn('devices', d.id);
      throw error;
    }
    await this.apply();
    return stored.map((d) => this._maskDevice(d));
  }

  async remove(id) {
    if (!this.profiles.removeIn('devices', id)) return false;
    await this.apply();
    return true;
  }

  async test(input) {
    const device = this._normalizeEdit(input, input?.id, { tags: [] });
    const target = await this._target(device);
    const started = Date.now();
    try {
      const r = await this.supervisor.testConnection(this._pinned(device, target));
      return { ok: true, latencyMs: r?.latencyMs ?? Date.now() - started, info: r?.info ?? null };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  probe(id, args) {
    if (!this.profiles.getIn('devices', id)) throw new DeviceValidationError('device not found');
    return this.supervisor.probe(id, args || {});
  }

  /** Browse the controller's own tags (e.g. EtherNet/IP symbol list). */
  browse(id, node) {
    const device = this.profiles.getIn('devices', id);
    if (!device) throw new DeviceValidationError('device not found');
    const caps = this.protocols().find((p) => p.id === device.protocol)?.capabilities;
    if (!caps?.browse) throw new DeviceValidationError(`${device.protocol} devices cannot be browsed; enter tags manually or import a CSV`);
    // Folder nodes need a unique address for consumers that key on it.
    return this.supervisor
      .browse(id, node || undefined, 20000)
      .then((nodes) => (nodes || []).map((n) => (n.kind === 'folder' && !n.address ? { ...n, address: n.id } : n)));
  }

  getValues(id) {
    return Object.fromEntries(this.values.get(id) || []);
  }

  // ---- data path ---------------------------------------------------------------

  _onSamples(batch) {
    if (!batch || !Array.isArray(batch.samples)) return;
    const { deviceId } = batch;
    let store = this.values.get(deviceId);
    if (!store) this.values.set(deviceId, (store = new Map()));
    let dirty = this._dirty.get(deviceId);
    for (const s of batch.samples) {
      const tRead = s.tRead || batch.tRead || Date.now();
      // A quality transition is sent once by the runtime; if the UI misses it
      // the row shows a stale Good forever, so it must not ride a droppable emit.
      const before = store.get(s.key);
      if (this.io && (!before || before.q !== s.q)) this._reliable.add(deviceId);
      store.set(s.key, { v: s.v, type: s.type, q: s.q, qReason: s.qReason, tRead });
      if (this.io) {
        if (!dirty) this._dirty.set(deviceId, (dirty = new Set()));
        dirty.add(s.key);
      }
      this.emit('sample', {
        sourceType: 'device',
        sourceId: deviceId,
        address: s.key,
        v: s.v,
        type: s.type || 'unknown',
        q: s.q,
        qReason: s.qReason,
        ...(s.tSource !== undefined ? { tSource: s.tSource } : {}),
        tRead
      });
    }
    // Batch boundary: everything above came from one poll-group cycle.
    this.emit('batch-end', { sourceType: 'device', sourceId: deviceId });
    if (this.io && !this._flushTimer) {
      this._flushTimer = setTimeout(() => this._flushValues(), VALUE_FLUSH_MS);
      this._flushTimer.unref?.();
    }
  }

  /** Coalesced UI updates: one event per window carrying every touched device. */
  _flushValues() {
    this._flushTimer = null;
    // ONE event per flush for all devices. Socket.IO drops a volatile packet
    // whenever the transport is still busy with the previous one, so a loop of
    // per-device volatile emits delivered only the first device's values.
    const batch = [];
    for (const [deviceId, keys] of this._dirty) {
      const store = this.values.get(deviceId);
      if (!store) continue;
      const values = {};
      for (const key of keys) values[key] = store.get(key);
      batch.push({ deviceId, values });
    }
    // Routine value churn may be dropped for a lagging client; a flush that
    // carries a quality change is delivered reliably.
    const target = this._reliable.size ? this.io : this.io.volatile || this.io;
    if (batch.length) target.emit('device-values', { batch });
    this._dirty.clear();
    this._reliable.clear();
  }

  _onState(evt) {
    if (!evt?.deviceId) return;
    const prev = this.states.get(evt.deviceId);
    this.states.set(evt.deviceId, { state: evt.state, phase: evt.phase, reason: evt.reason, since: evt.since });
    this.io?.emit('device-state', evt);
    if (!prev || prev.state !== evt.state) {
      this.emit('source-state', { sourceType: 'device', sourceId: evt.deviceId, state: evt.state, reason: evt.reason });
    }
  }
}

module.exports = { DeviceManager, DeviceValidationError, SecretRequiredError, DeviceConflictError, DRIVER_MODULES, tagMetaError };
