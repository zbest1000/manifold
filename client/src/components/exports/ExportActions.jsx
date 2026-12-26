import { useState } from 'react';
import { FileDown, FileUp } from 'lucide-react';
import { Button, IconButton } from '@/components/ui';
import { useReadOnly, READ_ONLY_REASON } from '@/store/selectors';
import ExportDialog from './ExportDialog';
import BundleImportDialog from './BundleImportDialog';

const KEY = { mapping: 'mappings', pipeline: 'pipelines', model: 'models' };

/** Why the export controls are disabled for a viewer session: the server refuses every /api/exports route. */
const EXPORT_ADMIN_REASON = 'Exporting needs an administrator session: an export holds settings and captured values.';

/**
 * The "Export" and "Import bundle" buttons of a page. Export opens the shared dialog with every
 * item of `kind` ticked; the user unticks items or adds items of the other kinds there.
 * `kind`: 'mapping' | 'pipeline' | 'model'.
 */
export function ExportActions({ kind, onImported, size = 'md' }) {
  const [open, setOpen] = useState(null); // 'export' | 'import'
  const readOnly = useReadOnly();
  return (
    <>
      <Button variant="secondary" size={size} onClick={() => setOpen('export')} disabled={readOnly} title={readOnly ? EXPORT_ADMIN_REASON : undefined}>
        <FileDown size={size === 'sm' ? 12 : 14} aria-hidden="true" /> Export
      </Button>
      <Button variant="secondary" size={size} onClick={() => setOpen('import')} disabled={readOnly} title={readOnly ? READ_ONLY_REASON : undefined}>
        <FileUp size={size === 'sm' ? 12 : 14} aria-hidden="true" /> Import bundle
      </Button>
      {open === 'export' && <ExportDialog initial={{ [KEY[kind]]: 'all' }} onClose={() => setOpen(null)} />}
      {open === 'import' && <BundleImportDialog onClose={() => setOpen(null)} onImported={onImported} />}
    </>
  );
}

/** Row action: export this one item. `what` names it for the label, for example "route Raw to UNS". */
export function ExportItemButton({ kind, id, what, size = 14 }) {
  const [open, setOpen] = useState(false);
  const readOnly = useReadOnly();
  return (
    <>
      <IconButton icon={FileDown} label={readOnly ? EXPORT_ADMIN_REASON : `Export ${what}`} size={size} onClick={() => setOpen(true)} disabled={readOnly} />
      {open && <ExportDialog initial={{ [KEY[kind]]: [id] }} onClose={() => setOpen(false)} />}
    </>
  );
}
