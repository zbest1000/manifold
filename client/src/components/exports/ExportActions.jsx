import { useState } from 'react';
import { FileDown, FileUp } from 'lucide-react';
import { Button, IconButton } from '@/components/ui';
import { useReadOnly, READ_ONLY_REASON } from '@/store/selectors';
import ExportDialog from './ExportDialog';
import BundleImportDialog from './BundleImportDialog';

const KEY = { mapping: 'mappings', pipeline: 'pipelines', model: 'models' };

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
      <Button variant="secondary" size={size} onClick={() => setOpen('export')}>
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
  return (
    <>
      <IconButton icon={FileDown} label={`Export ${what}`} size={size} onClick={() => setOpen(true)} />
      {open && <ExportDialog initial={{ [KEY[kind]]: [id] }} onClose={() => setOpen(false)} />}
    </>
  );
}
