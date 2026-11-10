'use client';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

// Floating action bar for the contacts bulk selection. The count is announced
// through a polite live region; actions are passed in by the table so this
// stays presentational.
export function BulkBar({
  count,
  busy,
  onCopyEmails,
  onExportCsv,
  onArchive,
  onClear,
}: {
  count: number;
  busy: boolean;
  onCopyEmails: () => void;
  onExportCsv: () => void;
  onArchive: () => void;
  onClear: () => void;
}) {
  if (count === 0) return null;
  return (
    <div
      role="region"
      aria-label="Selected contacts"
      style={{
        background: 'var(--t-background-secondary)',
        border: '1px solid var(--t-border-color-medium)',
        borderRadius: 'var(--t-border-radius-lg)',
        bottom: 'var(--t-spacing-5)',
        boxShadow: 'var(--t-shadow-md, 0 4px 16px rgb(0 0 0 / 0.12))',
        left: '50%',
        padding: 'var(--t-spacing-3) var(--t-spacing-4)',
        position: 'fixed',
        transform: 'translateX(-50%)',
        zIndex: 30,
      }}
    >
      <div className="bc-row" aria-live="polite">
        <Text size="sm" weight="medium">
          {count} selected
        </Text>
        <button type="button" className="bc-button bc-button-secondary" onClick={onCopyEmails} disabled={busy}>
          Copy emails
        </button>
        <button type="button" className="bc-button bc-button-secondary" onClick={onExportCsv} disabled={busy}>
          Export selected as CSV
        </button>
        <button type="button" className="bc-button" onClick={onArchive} disabled={busy}>
          Archive
        </button>
        <button type="button" className="bc-button bc-button-secondary" onClick={onClear}>
          Clear
        </button>
      </div>
    </div>
  );
}
