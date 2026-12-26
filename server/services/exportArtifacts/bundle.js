'use strict';

const { randomUUID: uuidv4 } = require('crypto');
const systemRoutes = require('../../routes/system');
const { validateRoute } = require('../../routes/pipelines');
const { validateModel } = require('../../routes/models');
const bindingModel = require('../bindingModel');
const { filterProblem } = require('../mqttMatch');
const { ExportError, KINDS, DEP_LABEL, depsOf, collectDependencies, contractsUsed, describeDependency } = require('./items');

/**
 * Manifold bundle: the selected mappings, pipelines and models (and the schema contracts that
 * watch their output topics) as one file another Manifold can import.
 *
 *   {
 *     manifoldBundle: 1, exportedAt, manifoldVersion,
 *     dependencies: [{ key, kind, label, id, name, type?, usedBy: [...] }],   names only
 *     config: { manifoldConfig: 1, bindings: [...], pipelines: [...], models: [...], contracts: [...] }
 *   }
 *
 * `config` is a document of the existing settings export (GET /api/system/config/export) cut down
 * to the selected items: it is built by the same buildExport (so the same secret redaction) and
 * checked on import by the same validateImport. What the bundle adds is the dependency list and an
 * import that
 *   - needs every dependency mapped to a connection that exists on the target,
 *   - validates every remapped item with the validation its own editor uses,
 *   - applies nothing unless all of that holds, and
 *   - stores every imported item switched off (enabled: false), so nothing publishes until a person
 *     turns it on. The settings import keeps the enabled flag of the file; the bundle import does not.
 */

const BUNDLE_COLLECTIONS = ['bindings', 'pipelines', 'models', 'contracts'];
const MAX_BUNDLE_ITEMS = 500;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- export ----------------------------------------------------------------------------

function buildBundle(items, ctx, meta) {
  const contracts = contractsUsed(items, ctx);
  const picked = { bindings: new Set(), pipelines: new Set(), models: new Set(), contracts: new Set(contracts.map((c) => c.contract.id)) };
  for (const item of items) picked[item.collection].add(item.id);
  // The settings export, over a view of the profile store that holds only the selection.
  const view = {
    listIn: (c) => (picked[c] ? ctx.profiles.listIn(c).filter((o) => picked[c].has(o.id)) : []),
    mounts: () => [],
    alertRules: () => []
  };
  const full = systemRoutes.buildExport(view);
  const config = { manifoldConfig: 1 };
  for (const c of BUNDLE_COLLECTIONS) {
    config[c] = (full[c] || []).map((o) => {
      const { rev: _rev, updatedAt: _updatedAt, ...rest } = o;
      return rest;
    });
  }
  const dependencies = collectDependencies(items, ctx);
  for (const { contract, usedBy } of contracts) {
    const key = `broker:${contract.brokerId}`;
    let dep = dependencies.find((d) => d.key === key);
    if (!dep) {
      const info = describeDependency(ctx, 'broker', contract.brokerId);
      dep = { key, kind: 'broker', label: DEP_LABEL.broker, id: contract.brokerId, name: info.name, usedBy: [] };
      dependencies.push(dep);
    }
    dep.usedBy.push({ kind: 'contract', id: contract.id, name: contract.name || contract.filter, field: 'brokerId', role: `watches the output of ${usedBy.length} exported item(s)` });
  }
  return {
    manifoldBundle: 1,
    exportedAt: meta.generatedAt,
    manifoldVersion: meta.version,
    notice: 'Holds no passwords, tokens or addresses of connections. Import it with POST /api/exports/bundle/import or the Import bundle dialog; every dependency must be mapped to a connection of the target instance. Imported items arrive switched off.',
    dependencies,
    config
  };
}

// ---- import ------------------------------------------------------------------------------

/** Structure check of an uploaded bundle: -> { errors, config }. */
function checkStructure(bundle) {
  if (!isPlainObject(bundle) || bundle.manifoldBundle !== 1) return { errors: ['not a Manifold bundle (missing manifoldBundle: 1)'] };
  const config = bundle.config;
  if (!isPlainObject(config) || config.manifoldConfig !== 1) return { errors: ['the bundle has no config section (config.manifoldConfig: 1)'] };
  const errors = [];
  for (const key of Object.keys(config)) {
    if (key !== 'manifoldConfig' && !BUNDLE_COLLECTIONS.includes(key)) errors.push(`config.${String(key).slice(0, 40)}: a bundle holds only ${BUNDLE_COLLECTIONS.join(', ')}`);
  }
  if (errors.length) return { errors };
  // The settings import's own validation: ids, sizes, depth, forbidden keys.
  errors.push(...systemRoutes.validateImport(config));
  const count = BUNDLE_COLLECTIONS.reduce((n, c) => n + (Array.isArray(config[c]) ? config[c].length : 0), 0);
  if (count === 0) errors.push('the bundle holds no items');
  if (count > MAX_BUNDLE_ITEMS) errors.push(`the bundle holds more than ${MAX_BUNDLE_ITEMS} items`);
  if (bundle.dependencies !== undefined && !Array.isArray(bundle.dependencies)) errors.push('dependencies: must be an array');
  return { errors, config };
}

const KIND_OF = { bindings: 'mapping', pipelines: 'pipeline', models: 'model' };

/** Dependencies recomputed from the items themselves (the bundle's own list is only used for names). */
function requiredDependencies(bundle, config) {
  const names = new Map();
  for (const d of Array.isArray(bundle.dependencies) ? bundle.dependencies : []) {
    if (isPlainObject(d) && typeof d.key === 'string') names.set(d.key, { name: typeof d.name === 'string' ? d.name.slice(0, 200) : null, type: typeof d.type === 'string' ? d.type.slice(0, 60) : null });
  }
  const map = new Map();
  const add = (dep, user) => {
    let d = map.get(dep.key);
    if (!d) {
      const known = names.get(dep.key) || {};
      d = { key: dep.key, kind: dep.kind, label: DEP_LABEL[dep.kind], id: dep.id, name: known.name || null, ...(known.type ? { type: known.type } : {}), usedBy: [] };
      map.set(dep.key, d);
    }
    d.usedBy.push(user);
  };
  for (const c of ['bindings', 'pipelines', 'models']) {
    for (const o of config[c] || []) {
      for (const dep of depsOf(KIND_OF[c], o)) add(dep, { kind: KIND_OF[c], id: o.id, name: o.name || null, field: dep.field, role: dep.role });
    }
  }
  for (const o of config.contracts || []) {
    if (o.brokerId) add({ key: `broker:${o.brokerId}`, kind: 'broker', id: String(o.brokerId) }, { kind: 'contract', id: o.id, name: o.name || null, field: 'brokerId', role: 'source' });
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Connections of this instance a dependency of `kind` can be mapped to: [{ id, name, type? }]. */
function candidates(ctx, kind) {
  const p = ctx.profiles;
  if (kind === 'broker') {
    const out = new Map();
    for (const b of p.brokers?.() || []) if (b.config?.id) out.set(b.config.id, { id: b.config.id, name: b.config.name || b.config.id });
    for (const c of ctx.mqttManager?.getConnections?.() || []) if (c?.id && !out.has(c.id)) out.set(c.id, { id: c.id, name: c.name || c.id });
    return [...out.values()];
  }
  if (kind === 'historian') return p.listIn('historians').map((h) => ({ id: h.id, name: h.name || h.id, type: h.type }));
  if (kind === 'device') return p.listIn('devices').map((d) => ({ id: d.id, name: d.name || d.id, type: d.protocol }));
  if (kind === 'deviceProfile') return p.listIn('deviceProfiles').map((d) => ({ id: d.id, name: d.name || d.id, type: d.protocol }));
  if (kind === 'opcua') return (p.opcuaEndpoints?.() || []).map((e) => ({ id: e.id, name: e.name || e.id }));
  return [];
}

/** Read-only look at a bundle against this instance: what it holds, what it needs, what is here. */
function inspectBundle(bundle, ctx) {
  const { errors, config } = checkStructure(bundle);
  if (errors.length) return { valid: false, errors: errors.slice(0, 20), items: [], dependencies: [] };
  const items = [];
  for (const c of BUNDLE_COLLECTIONS) {
    for (const o of config[c] || []) items.push({ collection: c, kind: KIND_OF[c] || 'contract', id: o.id, name: o.name || null, exists: Boolean(ctx.profiles.getIn(c, o.id)) });
  }
  const dependencies = requiredDependencies(bundle, config).map((d) => {
    const options = candidates(ctx, d.kind);
    const same = options.find((o) => o.id === d.id);
    const byName = d.name ? options.filter((o) => o.name === d.name) : [];
    return { ...d, candidates: options, suggested: same ? same.id : byName.length === 1 ? byName[0].id : null };
  });
  return {
    valid: true,
    errors: [],
    exportedAt: typeof bundle.exportedAt === 'string' ? bundle.exportedAt.slice(0, 40) : null,
    manifoldVersion: typeof bundle.manifoldVersion === 'string' ? bundle.manifoldVersion.slice(0, 40) : null,
    items,
    dependencies,
    missing: dependencies.filter((d) => !d.candidates.length).map((d) => ({ key: d.key, kind: d.kind, label: d.label, name: d.name })),
    notes: [
      'Every imported item is stored switched off. Turn each one on after you have checked it.',
      'The bundle holds no credentials. The connections it is mapped to keep their own.'
    ]
  };
}

/** A copy of `obj` with every dependency id replaced through `to(kind, id)`. */
function remap(collection, obj, to) {
  const o = structuredClone(obj);
  if (collection === 'pipelines') {
    if (o.source?.brokerId) o.source.brokerId = to('broker', o.source.brokerId);
    if (o.target?.type === 'mqtt' && o.target.brokerId) o.target.brokerId = to('broker', o.target.brokerId);
    if (o.target?.type === 'historian' && o.target.historianId) o.target.historianId = to('historian', o.target.historianId);
  } else if (collection === 'models') {
    if (o.target?.brokerId) o.target.brokerId = to('broker', o.target.brokerId);
    for (const a of Array.isArray(o.attributes) ? o.attributes : []) if (a?.source?.brokerId) a.source.brokerId = to('broker', a.source.brokerId);
  } else if (collection === 'contracts') {
    if (o.brokerId) o.brokerId = to('broker', o.brokerId);
  } else if (collection === 'bindings') {
    const s = o.source || {};
    if (s.brokerId) s.brokerId = to('broker', s.brokerId);
    if (s.type === 'device' && s.deviceId) s.deviceId = to('device', s.deviceId);
    if (s.type === 'device-profile' && s.profileId) s.profileId = to('deviceProfile', s.profileId);
    if (s.type === 'opcua' && s.connectionId) s.connectionId = to('opcua', s.connectionId);
    const t = o.target || {};
    if (t.brokerId) t.brokerId = to('broker', t.brokerId);
    if (t.historian?.historianId) t.historian.historianId = to('historian', t.historian.historianId);
    if (isPlainObject(t.assetPaths)) t.assetPaths = Object.fromEntries(Object.entries(t.assetPaths).map(([deviceId, path]) => [to('device', deviceId), path]));
  }
  return o;
}

function exists(ctx, kind, id) {
  return candidates(ctx, kind).some((c) => c.id === id);
}

/** The validation each item's own editor runs. Returns the body to store, or throws ExportError. */
function validateItem(collection, obj, ctx) {
  const where = `${KIND_OF[collection] || 'contract'} "${obj.name || obj.id}"`;
  if (collection === 'pipelines') {
    const problem = validateRoute(obj);
    if (problem) throw new ExportError(`${where}: ${problem}`);
    return { name: obj.name || null, enabled: false, source: { brokerId: obj.source.brokerId, filter: obj.source.filter }, transforms: obj.transforms || [], target: obj.target };
  }
  if (collection === 'models') {
    const problem = validateModel(obj);
    if (problem) throw new ExportError(`${where}: ${problem}`);
    return {
      name: obj.name || null,
      enabled: false,
      target: { brokerId: obj.target.brokerId, topic: obj.target.topic, retain: Boolean(obj.target.retain) },
      publishMode: obj.publishMode === 'interval' ? 'interval' : 'on-change',
      intervalMs: Number(obj.intervalMs) > 0 ? Number(obj.intervalMs) : 5000,
      envelope: Boolean(obj.envelope),
      staleMs: Number(obj.staleMs) > 0 ? Number(obj.staleMs) : 60_000,
      attributes: obj.attributes
    };
  }
  if (collection === 'contracts') {
    if (!obj.brokerId || !obj.filter) throw new ExportError(`${where}: brokerId and filter are required`);
    const fp = filterProblem(obj.filter);
    if (fp) throw new ExportError(`${where}: filter "${obj.filter}" ${fp}`);
    if (!isPlainObject(obj.schema) || !obj.schema.type) throw new ExportError(`${where}: schema is required`);
    return { name: obj.name || null, brokerId: obj.brokerId, filter: obj.filter, schema: obj.schema, lockedAt: typeof obj.lockedAt === 'string' ? obj.lockedAt : new Date().toISOString(), enabled: false };
  }
  try {
    const body = bindingModel.validateBinding({ ...obj, enabled: false }, { profiles: ctx.profiles });
    return { ...body, enabled: false };
  } catch (error) {
    if (error instanceof bindingModel.BindingValidationError) throw new ExportError(`${where}: ${error.message}`);
    throw error;
  }
}

/**
 * Import a bundle. `mapping`: { '<kind>:<id in the bundle>': '<id on this instance>' } for every
 * dependency. `existing`: what to do with an item whose id is already stored here:
 *   'copy' (default)  store the imported item under a new id; the stored one is not touched
 *   'replace'         overwrite the stored item (its secrets are kept where the bundle has none)
 * Throws ExportError (400, with details) and changes nothing unless the whole bundle is valid.
 * -> { imported: [{ collection, kind, id, name, action, enabled: false }] }
 */
function importBundle(bundle, { mapping, existing = 'copy' } = {}, ctx) {
  const { errors, config } = checkStructure(bundle);
  if (errors.length) throw new ExportError('The bundle is not valid. Nothing was imported.', { details: errors.slice(0, 20) });
  if (existing !== 'copy' && existing !== 'replace') throw new ExportError('existing must be "copy" or "replace"');
  if (mapping !== undefined && !isPlainObject(mapping)) throw new ExportError('mapping must be an object: { "<kind>:<id in the bundle>": "<id on this instance>" }');
  const map = mapping || {};
  const deps = requiredDependencies(bundle, config);
  const known = new Set(deps.map((d) => d.key));
  for (const k of Object.keys(map)) if (!known.has(k)) throw new ExportError(`mapping names "${String(k).slice(0, 80)}", which is not a dependency of this bundle`);

  // 1. Every dependency mapped to something that exists here.
  const problems = [];
  for (const d of deps) {
    const target = Object.hasOwn(map, d.key) ? map[d.key] : undefined;
    const who = `${d.label} "${d.name || d.id}"`;
    if (typeof target !== 'string' || !target) problems.push({ key: d.key, kind: d.kind, name: d.name, problem: `${who} is not mapped to a ${d.label} of this instance` });
    else if (!exists(ctx, d.kind, target)) problems.push({ key: d.key, kind: d.kind, name: d.name, problem: `${who} is mapped to "${target.slice(0, 80)}", which is not a ${d.label} of this instance` });
  }
  if (problems.length) {
    throw new ExportError(`${problems.length} dependenc${problems.length === 1 ? 'y is' : 'ies are'} missing. Nothing was imported.`, { details: problems.map((p) => p.problem), missing: problems });
  }
  const to = (kind, id) => map[`${kind}:${id}`];

  // 2. Remap, pick ids, validate everything before the first write.
  const plan = [];
  const invalid = [];
  for (const c of BUNDLE_COLLECTIONS) {
    for (const raw of config[c] || []) {
      const stored = ctx.profiles.getIn(c, raw.id);
      const action = !stored ? 'created' : existing === 'replace' ? 'replaced' : 'copied';
      const id = action === 'copied' ? uuidv4() : raw.id;
      try {
        const { id: _id, rev: _rev, updatedAt: _updatedAt, ...rest } = remap(c, raw, to);
        let body = validateItem(c, { ...rest, id }, ctx);
        // Same rule as the settings import: where the file has no secret, keep the stored one.
        if (action === 'replaced') body = systemRoutes.restoreSecrets(body, systemRoutes.endpointMoved(c, body, stored) ? undefined : stored);
        const { id: _i, rev: _r, updatedAt: _u, ...clean } = body;
        plan.push({ collection: c, id, body: { ...clean, enabled: false }, action, previous: stored || null, name: raw.name || null });
      } catch (error) {
        if (!(error instanceof ExportError)) throw error;
        invalid.push(error.message);
      }
    }
  }
  if (invalid.length) throw new ExportError(`${invalid.length} item${invalid.length === 1 ? ' is' : 's are'} not valid on this instance. Nothing was imported.`, { details: invalid.slice(0, 20) });

  // 3. Apply. A failed write undoes the ones before it.
  const done = [];
  try {
    for (const step of plan) {
      ctx.profiles.upsertIn(step.collection, step.id, step.body);
      done.push(step);
    }
  } catch (error) {
    for (const step of done.reverse()) {
      try {
        if (step.previous) {
          const { rev: _rev, updatedAt: _updatedAt, id: _id, ...prev } = step.previous;
          ctx.profiles.upsertIn(step.collection, step.id, prev);
        } else ctx.profiles.removeIn(step.collection, step.id);
      } catch {
        // keep undoing the rest
      }
    }
    throw new ExportError(`The import failed while writing and was undone: ${error.message}`, { status: 500 });
  }
  return { imported: plan.map((s) => ({ collection: s.collection, kind: KIND_OF[s.collection] || 'contract', id: s.id, name: s.name, action: s.action, enabled: false })) };
}

module.exports = { buildBundle, inspectBundle, importBundle, checkStructure, BUNDLE_COLLECTIONS, KINDS };
