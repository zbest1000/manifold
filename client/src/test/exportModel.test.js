import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import {
  coverageGaps,
  coverageSummary,
  emptySelection,
  exportRequest,
  fileNameFrom,
  fileTree,
  formatBytes,
  initialMapping,
  parseBundle,
  requestProblem,
  resolveSelection,
  selectionCount,
  toggleId,
  totalBytes,
  unmapped,
  usedByText
} from '@/components/exports/exportModel';
import { isZip, readZipText, zipEntries } from '@/lib/zipRead';

const LISTING = {
  mappings: [{ id: 'g1' }, { id: 'g2' }],
  pipelines: [{ id: 'p1' }],
  models: []
};

describe('export selection', () => {
  it("resolves 'all' to every listed id and drops ids the server no longer lists", () => {
    expect(resolveSelection({ mappings: 'all' }, LISTING)).toEqual({ mappings: ['g1', 'g2'], pipelines: [], models: [] });
    expect(resolveSelection({ pipelines: ['p1', 'gone'], models: ['m9'] }, LISTING)).toEqual({ mappings: [], pipelines: ['p1'], models: [] });
    expect(resolveSelection(undefined, LISTING)).toEqual(emptySelection());
  });

  it('toggles one id without touching the other kinds', () => {
    const a = toggleId(emptySelection(), 'pipelines', 'p1', true);
    expect(a).toEqual({ mappings: [], pipelines: ['p1'], models: [] });
    expect(toggleId(a, 'pipelines', 'p1', true).pipelines).toEqual(['p1']);
    expect(toggleId(a, 'pipelines', 'p1', false).pipelines).toEqual([]);
    expect(selectionCount({ mappings: ['a', 'b'], pipelines: ['c'], models: [] })).toBe(3);
  });
});

describe('export request', () => {
  const base = { selection: { mappings: [], pipelines: ['p1'], models: [] }, artifacts: ['spec', 'brokers'], brokerTargets: ['emqx'], includeSamples: true };

  it('sends only the kinds that have a selection, and broker targets only with broker rule configs', () => {
    expect(exportRequest(base)).toEqual({ selection: { pipelines: ['p1'] }, artifacts: ['spec', 'brokers'], brokerTargets: ['emqx'], includeSamples: true });
    expect(exportRequest({ ...base, artifacts: ['spec'], includeSamples: false })).toEqual({ selection: { pipelines: ['p1'] }, artifacts: ['spec'], includeSamples: false });
  });

  it('builds no request, and says why, when the server would refuse it', () => {
    const none = { ...base, selection: emptySelection() };
    expect(exportRequest(none)).toBeNull();
    expect(requestProblem(none)).toMatch(/at least one item/);
    expect(exportRequest({ ...base, artifacts: [] })).toBeNull();
    expect(requestProblem({ ...base, artifacts: [] })).toMatch(/kind of artifact/);
    expect(exportRequest({ ...base, brokerTargets: [] })).toBeNull();
    expect(requestProblem({ ...base, brokerTargets: [] })).toMatch(/at least one broker/);
    expect(requestProblem(base)).toBeNull();
  });
});

describe('preview helpers', () => {
  it('builds a folder tree in file order and sums the sizes', () => {
    const files = [
      { path: 'README.md', bytes: 10 },
      { path: 'spec/tags.csv', bytes: 2048 },
      { path: 'spec/schemas/a.schema.json', bytes: 5 },
      { path: 'brokers/emqx/x.sql', bytes: 1 }
    ];
    const tree = fileTree(files);
    expect(tree.files.map((f) => f.name)).toEqual(['README.md']);
    expect(tree.dirs.map((d) => d.name)).toEqual(['spec', 'brokers']);
    expect(tree.dirs[0].files).toEqual([{ name: 'tags.csv', path: 'spec/tags.csv', bytes: 2048 }]);
    expect(tree.dirs[0].dirs[0].files[0].path).toBe('spec/schemas/a.schema.json');
    expect(totalBytes(files)).toBe(2064);
    expect(fileTree(undefined)).toEqual({ name: '', dirs: [], files: [] });
  });

  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(2048)).toBe('2.0 kB');
    expect(formatBytes(20480)).toBe('20 kB');
    expect(formatBytes(3 * 1048576)).toBe('3.0 MB');
    expect(formatBytes(undefined)).toBe('');
  });

  it('calls out untranslated steps for a partial item and the reasons for an untranslated one', () => {
    const partial = {
      status: 'partial',
      steps: [
        { step: 'Source filter', status: 'translated', detail: 'ok' },
        { step: 'QoS and retain', status: 'not-translated', detail: 'The policy cannot set them.' }
      ]
    };
    expect(coverageGaps(partial)).toEqual(['QoS and retain: The policy cannot set them.']);
    expect(coverageGaps({ status: 'none', reasons: ['Needs state.'], steps: [] })).toEqual(['Needs state.']);
    expect(coverageGaps({ status: 'full', steps: [{ step: 'a', status: 'translated', detail: 'b' }] })).toEqual([]);
    expect(coverageSummary({ items: [{ status: 'full' }, { status: 'none' }, { status: 'none' }, partial] })).toBe('1 full, 1 partial, 2 not translated');
    expect(coverageSummary({ items: [] })).toBe('nothing selected');
  });

  it('accepts only a plain file name from a download header', () => {
    expect(fileNameFrom('attachment; filename="manifold-export-20260102-030405.zip"', 'x.zip')).toBe('manifold-export-20260102-030405.zip');
    expect(fileNameFrom('attachment; filename="../../etc/passwd"', 'x.zip')).toBe('x.zip');
    expect(fileNameFrom(null, 'x.zip')).toBe('x.zip');
  });
});

describe('bundle import helpers', () => {
  const deps = [
    { key: 'broker:b1', label: 'MQTT broker', name: 'Plant', suggested: null, candidates: [{ id: 'x' }, { id: 'y' }], usedBy: [{ kind: 'pipeline', name: 'Raw', id: 'p1', role: 'source and target' }] },
    { key: 'historian:h1', label: 'historian', name: 'Hist', suggested: null, candidates: [{ id: 'only' }], usedBy: [] },
    { key: 'device:d1', label: 'device', name: 'Meter', suggested: 'd1', candidates: [{ id: 'd0' }, { id: 'd1' }], usedBy: [] },
    { key: 'opcua:u1', label: 'OPC UA connection', name: 'PLC', suggested: null, candidates: [], usedBy: [] }
  ];

  it('starts from the suggestion or the only candidate and leaves a real choice open', () => {
    const mapping = initialMapping(deps);
    expect(mapping).toEqual({ 'historian:h1': 'only', 'device:d1': 'd1' });
    expect(unmapped(deps, mapping).map((d) => d.key)).toEqual(['broker:b1', 'opcua:u1']);
    expect(unmapped(deps, { ...mapping, 'broker:b1': 'x', 'opcua:u1': 'z' })).toEqual([]);
    expect(usedByText(deps[0])).toBe('pipeline "Raw" (source and target)');
  });

  it('tells a bundle from the other JSON files of Manifold', () => {
    expect(parseBundle('{"manifoldBundle":1,"config":{}}').bundle).toEqual({ manifoldBundle: 1, config: {} });
    expect(parseBundle('{oops').error).toMatch(/not valid JSON/);
    expect(parseBundle('[]').error).toMatch(/does not hold a Manifold bundle/);
    expect(parseBundle('{"a":1}').error).toMatch(/does not hold a Manifold bundle/);
    expect(parseBundle('{"manifoldExport":1}').error).toMatch(/manifest of an export/);
    expect(parseBundle('{"manifoldConfig":1}').error).toMatch(/settings backup/);
  });
});

// A two-entry archive in the layout the server writes: one stored entry, one deflated.
function makeZip(entries) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const raw = enc.encode(e.text);
    const data = e.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, e.deflate ? 8 : 0, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const c = new Uint8Array(46 + name.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, e.deflate ? 8 : 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    c.set(name, 46);
    parts.push(local, data);
    central.push(c);
    offset += local.length + data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('reading a bundle out of an export ZIP', () => {
  const bundleText = JSON.stringify({ manifoldBundle: 1, config: { pipelines: [{ id: 'p1', name: 'x'.repeat(500) }] } });
  const zip = makeZip([
    { name: 'README.md', text: '# export\n' },
    { name: 'bundle/manifold-bundle.json', text: bundleText, deflate: true }
  ]);

  it('lists the entries and reads a stored and a deflated one', async () => {
    expect(isZip(zip)).toBe(true);
    expect(isZip(new TextEncoder().encode('{"manifoldBundle":1}'))).toBe(false);
    expect(zipEntries(zip).map((e) => [e.name, e.method])).toEqual([
      ['README.md', 0],
      ['bundle/manifold-bundle.json', 8]
    ]);
    expect(await readZipText(zip, 'README.md')).toBe('# export\n');
    expect(await readZipText(zip, 'bundle/manifold-bundle.json')).toBe(bundleText);
    expect(await readZipText(zip, 'nope.txt')).toBeNull();
  });

  it('refuses a damaged archive and an entry over the size limit', async () => {
    expect(() => zipEntries(new Uint8Array(40))).toThrow(/not a ZIP archive/);
    const cut = zip.slice();
    cut.fill(0, 0, 4); // the signature of the first local header
    await expect(readZipText(cut, 'README.md')).rejects.toThrow(/damaged/);
    await expect(readZipText(zip, 'bundle/manifold-bundle.json', { maxBytes: 100 })).rejects.toThrow(/larger than/);
  });
});
