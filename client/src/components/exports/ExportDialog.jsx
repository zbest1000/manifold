import { useEffect, useMemo, useRef, useState } from 'react';
import { FileDown, Folder, FileText } from 'lucide-react';
import toast from 'react-hot-toast';
import { exportsApi } from '@/lib/exportsApi';
import { downloadDataUrl } from '@/lib/download';
import { Button, Checkbox, Banner, Dialog, StatusText, Badge, Spinner, Table, THead, Th, Tr, Td } from '@/components/ui';
import { KINDS, STATUS_VIEW, coverageGaps, coverageSummary, emptySelection, exportRequest, fileTree, formatBytes, requestProblem, resolveSelection, selectionCount, toggleId, totalBytes } from './exportModel';

const sectionTitle = 'mb-2 text-sm font-medium text-fg';

function TreeNode({ node, depth = 0 }) {
  return (
    <ul className={depth ? 'ml-4 border-l border-line pl-2' : ''}>
      {node.dirs.map((d) => (
        <li key={d.name}>
          <span className="flex items-center gap-1.5 py-0.5 text-fg">
            <Folder size={12} aria-hidden="true" className="shrink-0 text-muted" />
            <span className="mono">{d.name}/</span>
          </span>
          <TreeNode node={d} depth={depth + 1} />
        </li>
      ))}
      {node.files.map((f) => (
        <li key={f.path} className="flex items-center gap-1.5 py-0.5">
          <FileText size={12} aria-hidden="true" className="shrink-0 text-subtle" />
          <span className="mono min-w-0 truncate text-fg" title={f.path}>
            {f.name}
          </span>
          <span className="ml-auto shrink-0 pl-2 text-xs tabular-nums text-subtle">{formatBytes(f.bytes)}</span>
        </li>
      ))}
    </ul>
  );
}

function CoverageTarget({ target }) {
  const ran = target.verification?.runAgainstBroker;
  return (
    <section aria-label={`${target.name} coverage`} data-testid={`coverage-${target.target}`}>
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-sm font-medium text-fg">{target.name}</h4>
        <Badge tone={ran ? 'good' : 'warn'}>{ran ? `Run against ${target.verification.broker}` : 'Not run against a real broker'}</Badge>
        <span className="text-xs text-muted">{coverageSummary(target)}</span>
      </div>
      {!ran && <p className="mb-2 text-xs text-muted">{target.verification?.statement}</p>}
      <Table caption={`${target.name}: what was translated`} className="min-w-[30rem]">
        <THead>
          <Th>Item</Th>
          <Th>Coverage</Th>
          <Th>Not translated, and why</Th>
        </THead>
        <tbody>
          {target.items.map((item) => {
            const view = STATUS_VIEW[item.status] || STATUS_VIEW.none;
            const gaps = coverageGaps(item);
            const translated = (item.steps || []).filter((s) => s.status === 'translated');
            return (
              <Tr key={item.item}>
                <Td header className="max-w-[12rem]">
                  <span className="block truncate font-medium text-fg">{item.name}</span>
                  <span className="text-xs text-subtle">{item.kind}</span>
                </Td>
                <Td>
                  <StatusText tone={view.tone}>{view.label}</StatusText>
                </Td>
                <Td className="text-xs text-muted">
                  {gaps.length === 0 ? (
                    <span>Every step is translated.</span>
                  ) : (
                    <ul className="list-disc space-y-0.5 pl-4">
                      {gaps.map((g, i) => (
                        <li key={i}>{g}</li>
                      ))}
                    </ul>
                  )}
                  {item.status !== 'none' && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-accent-text">
                        {translated.length} translated step{translated.length === 1 ? '' : 's'}, refused inputs and known differences
                      </summary>
                      <p className="mt-1 font-medium text-fg">Translated</p>
                      <ul className="list-disc space-y-0.5 pl-4">
                        {translated.map((s, i) => (
                          <li key={i}>
                            {s.step}: {s.detail}
                          </li>
                        ))}
                      </ul>
                      {item.refusedInputs?.length > 0 && (
                        <>
                          <p className="mt-1 font-medium text-fg">Inputs the rule refuses (it publishes nothing for them)</p>
                          <ul className="list-disc space-y-0.5 pl-4">
                            {item.refusedInputs.map((s, i) => (
                              <li key={i}>{s}</li>
                            ))}
                          </ul>
                        </>
                      )}
                      {item.differences?.length > 0 && (
                        <>
                          <p className="mt-1 font-medium text-fg">Differences from Manifold</p>
                          <ul className="list-disc space-y-0.5 pl-4">
                            {item.differences.map((s, i) => (
                              <li key={i}>{s}</li>
                            ))}
                          </ul>
                        </>
                      )}
                    </details>
                  )}
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
    </section>
  );
}

/**
 * Export dialog, shared by the Tags (mappings) and Pipelines (routes, models) pages. The user picks
 * items, artifact kinds, broker targets and whether samples are included; the right side previews
 * the archive (files, coverage per broker target, warnings) before anything is downloaded.
 * `initial` is the selection to start with: { mappings?, pipelines?, models? }, each an array of
 * ids or 'all' (every item of that kind).
 */
export default function ExportDialog({ initial, onClose }) {
  const [listing, setListing] = useState(null);
  const [listError, setListError] = useState(null);
  const [selection, setSelection] = useState(emptySelection);
  const [artifacts, setArtifacts] = useState(['spec', 'bundle', 'brokers']);
  const [brokerTargets, setBrokerTargets] = useState(null); // null until the listing names them
  const [includeSamples, setIncludeSamples] = useState(true);
  const [preview, setPreview] = useState({ state: 'idle' });
  const [downloading, setDownloading] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    let live = true;
    exportsApi
      .list()
      .then((data) => {
        if (!live) return;
        setListing(data);
        setSelection(resolveSelection(initial, data));
        setBrokerTargets((cur) => cur ?? data.brokerTargets.map((t) => t.id));
      })
      .catch((e) => live && setListError(e.message));
    return () => {
      live = false;
    };
    // The starting selection is read once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const options = useMemo(() => ({ selection, artifacts, brokerTargets: brokerTargets || [], includeSamples }), [selection, artifacts, brokerTargets, includeSamples]);
  const request = useMemo(() => (listing ? exportRequest(options) : null), [listing, options]);
  const problem = listing ? requestProblem(options) : null;

  // Preview follows the options, a moment after the last change; a slower earlier answer is dropped.
  useEffect(() => {
    if (!request) return undefined;
    const mine = ++seq.current;
    const timer = setTimeout(() => {
      setPreview((p) => ({ ...p, state: 'loading' }));
      exportsApi
        .preview(request)
        .then((data) => mine === seq.current && setPreview({ state: 'ready', data }))
        .catch((e) => mine === seq.current && setPreview({ state: 'error', error: e.message }));
    }, 250);
    return () => clearTimeout(timer);
  }, [request]);

  const download = async () => {
    if (!request || downloading) return;
    setDownloading(true);
    try {
      const { blob, fileName } = await exportsApi.download(request);
      const url = URL.createObjectURL(blob);
      downloadDataUrl(url, fileName);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`Downloaded ${fileName}`);
    } catch (e) {
      toast.error(`Export failed: ${e.message}`);
    } finally {
      setDownloading(false);
    }
  };

  const toggleArtifact = (id, on) => setArtifacts((cur) => (on ? [...cur.filter((x) => x !== id), id] : cur.filter((x) => x !== id)));
  const toggleTarget = (id, on) => setBrokerTargets((cur) => (on ? [...(cur || []).filter((x) => x !== id), id] : (cur || []).filter((x) => x !== id)));
  const data = request && preview.data ? preview.data : null;
  const tree = useMemo(() => (data ? fileTree(data.files) : null), [data]);
  const chosen = selectionCount(selection);

  return (
    <Dialog
      title="Export"
      description="Files an engineer can use to build the selected mappings, routes and models in another system. An export reads settings and changes none."
      size="max-w-6xl"
      onClose={onClose}
      onSubmit={download}
      footer={
        <>
          <span className="mr-auto text-xs text-muted" aria-live="polite">
            {data ? `${data.files.length} files, ${formatBytes(totalBytes(data.files))} before compression` : ''}
          </span>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button type="submit" loading={downloading} disabled={!request || preview.state === 'error'}>
            <FileDown size={14} aria-hidden="true" /> Download ZIP
          </Button>
        </>
      }
    >
      {listError && (
        <Banner variant="error" title="Could not load what can be exported">
          {listError}
        </Banner>
      )}
      {!listing && !listError && (
        <p className="flex items-center gap-2 text-sm text-muted">
          <Spinner label="Loading" /> Loading items
        </p>
      )}
      {listing && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          <div className="space-y-5">
            <fieldset>
              <legend className={sectionTitle}>Items ({chosen} selected)</legend>
              <div className="max-h-64 space-y-3 overflow-y-auto rounded-md border border-line bg-app p-3">
                {KINDS.map((k) => {
                  const items = listing[k.key] || [];
                  return (
                    <div key={k.key} role="group" aria-label={k.label}>
                      <p className="mb-1 text-xs font-medium text-muted">{k.label}</p>
                      {items.length === 0 && <p className="text-xs text-subtle">None.</p>}
                      <div className="space-y-1.5">
                        {items.map((item) => (
                          <Checkbox
                            key={item.id}
                            checked={selection[k.key].includes(item.id)}
                            onChange={(on) => setSelection((sel) => toggleId(sel, k.key, item.id, on))}
                            label={item.name || item.id}
                            description={[item.summary, item.enabled ? null : 'switched off', item.missing?.length ? 'broken reference' : null].filter(Boolean).join(' · ')}
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <fieldset>
              <legend className={sectionTitle}>Artifacts</legend>
              <div className="space-y-2">
                {listing.artifacts.map((a) => (
                  <Checkbox key={a.id} checked={artifacts.includes(a.id)} onChange={(on) => toggleArtifact(a.id, on)} label={a.name} description={a.description} />
                ))}
              </div>
            </fieldset>

            {artifacts.includes('brokers') && (
              <fieldset>
                <legend className={sectionTitle}>Brokers</legend>
                <div className="space-y-2">
                  {listing.brokerTargets.map((t) => (
                    <Checkbox
                      key={t.id}
                      checked={(brokerTargets || []).includes(t.id)}
                      onChange={(on) => toggleTarget(t.id, on)}
                      label={t.name}
                      description={t.verification?.runAgainstBroker ? `Rules of this form were run against ${t.verification.broker}.` : 'Not run against a real broker. Test the output before use.'}
                    />
                  ))}
                </div>
              </fieldset>
            )}

            <fieldset>
              <legend className={sectionTitle}>Samples</legend>
              <Checkbox
                checked={includeSamples}
                onChange={setIncludeSamples}
                label="Include sample inputs and outputs"
                description="Messages captured from the live topics, with the exact output Manifold produces for each. They hold real plant values. Leave them out if the files go to someone who must not see those values."
              />
            </fieldset>
          </div>

          <div className="min-w-0 space-y-4" aria-busy={preview.state === 'loading'}>
            <h3 className="flex items-center gap-2 text-sm font-medium text-fg">
              Preview
              {preview.state === 'loading' && <Spinner size={12} label="Updating the preview" />}
            </h3>
            {problem && <p className="text-sm text-muted">{problem}</p>}
            {!problem && preview.state === 'error' && (
              <Banner variant="error" title="This export cannot be built">
                {preview.error}
              </Banner>
            )}
            {data && (
              <>
                {data.warnings.length > 0 && (
                  <Banner variant="warn" title={`${data.warnings.length} warning${data.warnings.length === 1 ? '' : 's'}`}>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4" data-testid="export-warnings">
                      {data.warnings.map((w, i) => (
                        <li key={i}>{w.message}</li>
                      ))}
                    </ul>
                  </Banner>
                )}
                {data.coverage.length > 0 && (
                  <div className="space-y-4">
                    <h4 className="sr-only">Broker rule coverage</h4>
                    {data.coverage.map((t) => (
                      <CoverageTarget key={t.target} target={t} />
                    ))}
                  </div>
                )}
                <section aria-label="Files in the archive">
                  <h4 className="mb-1 text-sm font-medium text-fg">Files</h4>
                  <div className="rounded-md border border-line bg-app p-3 text-xs" data-testid="export-files">
                    <TreeNode node={tree} />
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
