'use client';

import { useState } from 'react';

import { Dialog } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  playbookAppliesToLabel,
  startPlaybookRun,
  type Playbook,
  type PlaybookRun,
} from '../../lib/playbooks.ts';
import { recordTitle, recordSubtitle, useRecordSearch, type RecordGroup } from '../../lib/shell/search.ts';
import type { ObjectRecord } from '../../lib/crm.ts';
import { errorMessage, screenError } from '../../lib/screens/errors.ts';

// "Use on a record" dialog: pick a record with the same search the header
// quick search uses, then start the playbook run on it. Records are filtered
// to the playbook's applies_to so a deal playbook never offers a contact.

function flatten(groups: RecordGroup[]): { record: ObjectRecord; typeKey: string; label: string }[] {
  return groups.flatMap((group) =>
    group.rows.map((record) => ({
      record,
      typeKey: group.typeKey,
      label: recordTitle(record),
    })),
  );
}

export type UseOnRecordDialogProps = {
  playbook: Playbook | null;
  onClose: () => void;
  onStarted: (run: PlaybookRun) => void;
};

export function UseOnRecordDialog({ playbook, onClose, onStarted }: UseOnRecordDialogProps) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = useRecordSearch(query, playbook !== null);
  const appliesTo = playbook?.applies_to ?? null;
  const options = flatten(search.groups).filter((item) => appliesTo === null || item.typeKey === appliesTo);
  const selected = options.find((item) => item.record.id === selectedId) ?? null;

  const start = async () => {
    if (!playbook || !selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      const run = await startPlaybookRun(playbook.id, {
        object_id: selected.record.id,
        due_at: dueDate ? `${dueDate}T12:00:00.000Z` : null,
      });
      onStarted(run);
      onClose();
    } catch (err) {
      setError(errorMessage(screenError(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={playbook !== null}
      onClose={onClose}
      title={playbook ? `Use "${playbook.title}" on a record` : 'Use on a record'}
      description={
        playbook
          ? `This playbook is for ${playbookAppliesToLabel(playbook.applies_to).toLowerCase()}.`
          : undefined
      }
      size="md"
    >
      <div className="bc-stack">
        <div>
          <label htmlFor="playbook-record-search">
            <Text size="sm" weight="medium">
              Find a record
            </Text>
          </label>
          <input
            id="playbook-record-search"
            className="bc-input"
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedId(null);
            }}
            placeholder="Type a name, email or domain"
            autoComplete="off"
          />
        </div>
        {search.status === 'loading' ? (
          <Text size="sm" color="secondary" role="status">
            Searching…
          </Text>
        ) : null}
        {search.status === 'empty' ? (
          <Text size="sm" color="secondary">
            No records match. Try a different name.
          </Text>
        ) : null}
        {search.status === 'error' ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">{search.error ?? 'Search failed.'}</Text>
          </div>
        ) : null}
        {options.length > 0 ? (
          <ul className="bc-stack" style={{ gap: 'var(--t-spacing-2)', listStyle: 'none', margin: 0, padding: 0 }}>
            {options.map((item) => (
              <li key={item.record.id}>
                <label className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
                  <input
                    type="radio"
                    name="playbook-record"
                    checked={selectedId === item.record.id}
                    onChange={() => setSelectedId(item.record.id)}
                  />
                  <span>
                    <Text size="sm" weight="medium">
                      {item.label}
                    </Text>{' '}
                    <Text size="sm" color="secondary">
                      {recordSubtitle(item.record, item.typeKey)}
                    </Text>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : null}
        <div>
          <label htmlFor="playbook-due-date">
            <Text size="sm" weight="medium">
              Due date (optional)
            </Text>
          </label>
          <input
            id="playbook-due-date"
            className="bc-input"
            type="date"
            value={dueDate}
            onChange={(event) => setDueDate(event.target.value)}
          />
        </div>
        {error ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">{error}</Text>
          </div>
        ) : null}
        <div className="bc-row">
          <button
            type="button"
            className="bc-button"
            disabled={!selected || busy}
            onClick={() => void start()}
          >
            {busy ? 'Starting…' : 'Start playbook'}
          </button>
          <button type="button" className="bc-button bc-button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </Dialog>
  );
}
