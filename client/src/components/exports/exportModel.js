// Pure helpers behind the export dialog and the bundle import dialog.

export const KINDS = [
  { key: 'mappings', kind: 'mapping', label: 'Mappings' },
  { key: 'pipelines', kind: 'pipeline', label: 'Pipeline routes' },
  { key: 'models', kind: 'model', label: 'Models' }
];

export const emptySelection = () => ({ mappings: [], pipelines: [], models: [] });

export const selectionCount = (sel) => KINDS.reduce((n, k) => n + (sel[k.key]?.length || 0), 0);

export function toggleId(sel, key, id, on) {
  const have = new Set(sel[key] || []);
  if (on) have.add(id);
  else have.delete(id);
  return { ...sel, [key]: [...have] };
}

/**
 * The selection once the server's listing is known. A kind given as 'all' becomes every listed
 * id of that kind; ids the server does not list (deleted meanwhile) drop out.
 */
export function resolveSelection(sel, listing) {
  const out = emptySelection();
  for (const k of KINDS) {
    const listed = (listing?.[k.key] || []).map((i) => i.id);
    if (sel?.[k.key] === 'all') out[k.key] = listed;
    else out[k.key] = (Array.isArray(sel?.[k.key]) ? sel[k.key] : []).filter((id) => listed.includes(id));
  }
  return out;
}

/** The request body for preview and download, or null when it would be refused (nothing chosen). */
export function exportRequest({ selection, artifacts, brokerTargets, includeSamples }) {
  const chosen = Object.fromEntries(KINDS.filter((k) => selection[k.key]?.length).map((k) => [k.key, selection[k.key]]));
  if (!Object.keys(chosen).length || !artifacts.length) return null;
  const wantsBrokers = artifacts.includes('brokers');
  if (wantsBrokers && !brokerTargets.length) return null;
  return { selection: chosen, artifacts, ...(wantsBrokers ? { brokerTargets } : {}), includeSamples };
}

/** Why there is no request yet, as a sentence for the preview pane. */
export function requestProblem({ selection, artifacts, brokerTargets }) {
  if (!selectionCount(selection)) return 'Choose at least one item to export.';
  if (!artifacts.length) return 'Choose at least one kind of artifact.';
  if (artifacts.includes('brokers') && !brokerTargets.length) return 'Choose at least one broker, or leave out broker rule configs.';
  return null;
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} kB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** Nested tree from a flat file list: { dirs: [{ name, ...tree }], files: [{ name, path, bytes }] }, folders first. */
export function fileTree(files) {
  const root = { name: '', dirs: [], files: [] };
  for (const f of files || []) {
    const parts = f.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.dirs.find((d) => d.name === part);
      if (!next) {
        next = { name: part, dirs: [], files: [] };
        node.dirs.push(next);
      }
      node = next;
    }
    node.files.push({ name: parts[parts.length - 1], path: f.path, bytes: f.bytes });
  }
  return root;
}

export const totalBytes = (files) => (files || []).reduce((n, f) => n + (f.bytes || 0), 0);

export const STATUS_VIEW = {
  full: { label: 'Full', tone: 'good' },
  partial: { label: 'Partial', tone: 'warn' },
  none: { label: 'Not translated', tone: 'neutral' }
};

/** What a coverage row must call out: the steps that were not translated, or the reasons nothing was. */
export function coverageGaps(item) {
  if (item.status === 'none') return item.reasons || [];
  return (item.steps || []).filter((s) => s.status !== 'translated').map((s) => `${s.step}: ${s.detail}`);
}

/** One line per target, for the summary above the coverage tables. */
export function coverageSummary(target) {
  const n = { full: 0, partial: 0, none: 0 };
  for (const i of target.items || []) n[i.status] = (n[i.status] || 0) + 1;
  const parts = [];
  if (n.full) parts.push(`${n.full} full`);
  if (n.partial) parts.push(`${n.partial} partial`);
  if (n.none) parts.push(`${n.none} not translated`);
  return parts.join(', ') || 'nothing selected';
}

/** File name from a Content-Disposition header, or the fallback. Only plain names are accepted. */
export function fileNameFrom(header, fallback) {
  const m = /filename="([A-Za-z0-9._-]+)"/.exec(header || '');
  return m ? m[1] : fallback;
}

// ---- bundle import ----

/** The mapping to start from: the server's suggestion per dependency, else the only candidate, else nothing. */
export function initialMapping(dependencies) {
  const out = {};
  for (const d of dependencies || []) {
    if (d.suggested) out[d.key] = d.suggested;
    else if (d.candidates?.length === 1) out[d.key] = d.candidates[0].id;
  }
  return out;
}

/** Dependencies still without a connection on this instance. */
export const unmapped = (dependencies, mapping) => (dependencies || []).filter((d) => !mapping[d.key]);

export const usedByText = (dep) => (dep.usedBy || []).map((u) => `${u.kind} "${u.name || u.id}" (${u.role})`).join(', ');

/** Parse the text of a bundle file. Returns { bundle } or { error }. */
export function parseBundle(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { error: `The file is not valid JSON: ${e.message}` };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'The file does not hold a Manifold bundle.' };
  if (data.manifoldExport && !data.manifoldBundle) return { error: 'This is the manifest of an export. Choose bundle/manifold-bundle.json, or the whole ZIP.' };
  if (data.manifoldConfig && !data.manifoldBundle) return { error: 'This is a settings backup, not a bundle. Import it under Settings, Configuration.' };
  if (!data.manifoldBundle) return { error: 'The file does not hold a Manifold bundle.' };
  return { bundle: data };
}
