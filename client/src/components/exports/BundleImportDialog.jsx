import { useId, useState } from 'react';
import { FileUp } from 'lucide-react';
import clsx from 'clsx';
import { exportsApi } from '@/lib/exportsApi';
import { isZip, readZipText } from '@/lib/zipRead';
import { Button, Banner, Dialog, Radio, Select, StatusText, buttonClass, Table, THead, Th, Tr, Td } from '@/components/ui';
import { useReadOnly, READ_ONLY_REASON } from '@/store/selectors';
import { initialMapping, parseBundle, unmapped, usedByText } from './exportModel';

const BUNDLE_PATH = 'bundle/manifold-bundle.json';
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const ACTION_TEXT = { created: 'Added', copied: 'Added as a copy', replaced: 'Replaced' };

async function readBundleFile(file) {
  if (file.size > MAX_FILE_BYTES) return { error: 'The file is larger than 64 MB.' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (isZip(bytes)) {
    try {
      const text = await readZipText(bytes, BUNDLE_PATH);
      if (text === null) return { error: `The archive holds no ${BUNDLE_PATH}. It was exported without the Manifold bundle.` };
      return parseBundle(text);
    } catch (e) {
      return { error: e.message };
    }
  }
  return parseBundle(new TextDecoder().decode(bytes));
}

/**
 * Import a Manifold bundle. Step 1: choose the file (manifold-bundle.json, or the export ZIP).
 * Step 2: map every connection the bundle needs to a connection of this instance. Nothing is
 * imported until every dependency is mapped and the whole bundle is valid; imported items are
 * stored switched off.
 */
export default function BundleImportDialog({ onClose, onImported }) {
  const readOnly = useReadOnly();
  const fileId = useId();
  const [fileName, setFileName] = useState('');
  const [bundle, setBundle] = useState(null);
  const [info, setInfo] = useState(null);
  const [mapping, setMapping] = useState({});
  const [existing, setExisting] = useState('copy');
  const [error, setError] = useState(null); // { message, details? }
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const choose = async (file) => {
    setFileName(file.name);
    setBundle(null);
    setInfo(null);
    setResult(null);
    setError(null);
    setBusy(true);
    try {
      const parsed = await readBundleFile(file);
      if (parsed.error) return setError({ message: parsed.error });
      const seen = await exportsApi.inspectBundle(parsed.bundle);
      if (!seen.valid) return setError({ message: 'The bundle is not valid. Nothing was imported.', details: seen.errors });
      setBundle(parsed.bundle);
      setInfo(seen);
      setMapping(initialMapping(seen.dependencies));
    } catch (e) {
      setError({ message: e.message, details: e.details });
    } finally {
      setBusy(false);
    }
  };

  const open = info ? unmapped(info.dependencies, mapping) : [];
  const clashes = info ? info.items.filter((i) => i.exists).length : 0;
  const canImport = Boolean(bundle && info && open.length === 0 && !readOnly && !result);

  const run = async () => {
    if (!canImport || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await exportsApi.importBundle(bundle, mapping, existing);
      setResult(res.imported);
      onImported?.(res.imported);
    } catch (e) {
      setError({ message: e.message, details: e.details });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Import a bundle"
      description="Adds the mappings, routes and models of a Manifold bundle to this instance. Every imported item is stored switched off."
      size="xl"
      onClose={onClose}
      onSubmit={run}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {result ? 'Done' : 'Cancel'}
          </Button>
          {!result && (
            <Button type="submit" loading={busy && Boolean(info)} disabled={!canImport} title={readOnly ? READ_ONLY_REASON : undefined}>
              Import switched off
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-5">
        <div>
          <p className="mb-2 text-sm text-muted">
            Choose <span className="mono">manifold-bundle.json</span> or the ZIP of an export that includes the bundle.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor={fileId} className={clsx(buttonClass('secondary'), 'cursor-pointer focus-within:ring-2 focus-within:ring-accent')}>
              <FileUp size={14} aria-hidden="true" /> Choose file
              <input
                id={fileId}
                type="file"
                accept=".json,.zip,application/json,application/zip"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) choose(f);
                }}
              />
            </label>
            {fileName && <span className="mono min-w-0 truncate text-sm text-fg">{fileName}</span>}
            {busy && !info && <span className="text-sm text-muted">Reading</span>}
          </div>
        </div>

        {error && (
          <Banner variant="error" title={error.message}>
            {error.details?.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-4" data-testid="import-errors">
                {error.details.map((d, i) => (
                  <li key={i}>{typeof d === 'string' ? d : d.error || JSON.stringify(d)}</li>
                ))}
              </ul>
            )}
          </Banner>
        )}

        {info && !result && (
          <>
            <section aria-label="Connections the bundle needs">
              <h3 className="mb-1 text-sm font-medium text-fg">Connections</h3>
              <p className="mb-2 text-sm text-muted">The bundle holds no connections and no credentials. Choose the connection of this instance each one stands for.</p>
              {info.dependencies.length === 0 ? (
                <p className="text-sm text-muted">The bundle needs no connection.</p>
              ) : (
                <ul className="divide-y divide-line rounded-md border border-line bg-app">
                  {info.dependencies.map((d) => (
                    <li key={d.key} className="grid grid-cols-1 gap-x-4 gap-y-2 px-3 py-2.5 sm:grid-cols-2">
                      <div className="min-w-0">
                        <p className="text-sm text-fg">
                          {d.label} <span className="font-medium">{d.name || d.id}</span>
                          {d.type ? <span className="text-muted"> ({d.type})</span> : null}
                        </p>
                        <p className="text-xs text-subtle">Used by {usedByText(d)}</p>
                      </div>
                      {d.candidates.length === 0 ? (
                        <StatusText tone="bad" className="whitespace-normal">
                          Missing: this instance has no {d.label}. Add one, then import again.
                        </StatusText>
                      ) : (
                        <Select
                          label={`${d.label} on this instance for ${d.name || d.id}`}
                          hideLabel
                          value={mapping[d.key] || ''}
                          onChange={(e) => setMapping((m) => ({ ...m, [d.key]: e.target.value }))}
                          error={mapping[d.key] ? undefined : 'Choose a connection'}
                        >
                          <option value="">Choose a connection</option>
                          {d.candidates.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name || c.id}
                              {c.type ? ` (${c.type})` : ''}
                            </option>
                          ))}
                        </Select>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-label="Items in the bundle">
              <h3 className="mb-1 text-sm font-medium text-fg">Items ({info.items.length})</h3>
              <Table caption="Items in the bundle" className="min-w-[24rem]">
                <THead>
                  <Th>Kind</Th>
                  <Th>Name</Th>
                  <Th>On this instance</Th>
                </THead>
                <tbody>
                  {info.items.map((i) => (
                    <Tr key={`${i.kind}:${i.id}`}>
                      <Td className="text-muted">{i.kind}</Td>
                      <Td header className="font-medium text-fg">
                        {i.name || i.id}
                      </Td>
                      <Td className="text-xs text-muted">{i.exists ? 'An item with this id exists' : 'New'}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </section>

            {clashes > 0 && (
              <fieldset>
                <legend className="mb-2 text-sm font-medium text-fg">
                  {clashes} item{clashes === 1 ? '' : 's'} already exist{clashes === 1 ? 's' : ''} here
                </legend>
                <div className="space-y-2">
                  <Radio name="existing" value="copy" checked={existing === 'copy'} onChange={setExisting} label="Add as copies" description="The stored items are not touched. Each imported item gets a new id." />
                  <Radio name="existing" value="replace" checked={existing === 'replace'} onChange={setExisting} label="Replace the stored items" description="The stored item is overwritten and switched off. Its stored credentials are kept." />
                </div>
              </fieldset>
            )}

            {open.length > 0 && (
              <Banner variant="warn" title={`${open.length} connection${open.length === 1 ? ' is' : 's are'} not mapped`}>
                Nothing is imported until every connection is mapped: {open.map((d) => `${d.label} "${d.name || d.id}"`).join(', ')}.
              </Banner>
            )}
          </>
        )}

        {result && (
          <Banner variant="success" title={`Imported ${result.length} item${result.length === 1 ? '' : 's'}, all switched off`}>
            <ul className="list-disc space-y-0.5 pl-4" data-testid="import-result">
              {result.map((r) => (
                <li key={`${r.kind}:${r.id}`}>
                  {ACTION_TEXT[r.action] || r.action}: {r.kind} {r.name || r.id}
                </li>
              ))}
            </ul>
            <p className="mt-1">Check each item, then turn it on where it is listed.</p>
          </Banner>
        )}
      </div>
    </Dialog>
  );
}
