'use client';

import { EmptyState, ErrorPanel, Skeleton, SkeletonRegion } from '@bc/brand';
import { useState } from 'react';

import { errorDetails, errorMessage, screenError } from '../../lib/screens/errors.ts';
import type { FieldChange, ObjectHistoryEntry } from '../../lib/record/api.ts';
import {
  actorText,
  formatDateTime,
  humanizeField,
  historySummary,
  truncateText,
  valueToText,
} from '../../lib/record/format.ts';
import { useObjectHistory } from '../../lib/record/queries.ts';
import styles from './record.module.css';

function HistoryValue({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false);
  const text = valueToText(value);
  const short = truncateText(text, 80);
  if (!short.truncated) return <span>{short.text}</span>;
  return (
    <span>
      {open ? text : short.text}{' '}
      <button type="button" className={styles.showAll} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? 'Show less' : 'Show all'}
      </button>
    </span>
  );
}

function ChangeLine({ change }: { change: FieldChange }) {
  return (
    <span>
      {humanizeField(change.field)} from <HistoryValue value={change.before} /> to <HistoryValue value={change.after} />
    </span>
  );
}

function HistoryEntry({ entry, currentPrincipalId }: { entry: ObjectHistoryEntry; currentPrincipalId: string | null }) {
  return (
    <li className={styles.historyItem}>
      {entry.change === 'updated' && entry.changes.length === 1 ? (
        <p style={{ margin: 0 }}>
          Changed <ChangeLine change={entry.changes[0]!} />
        </p>
      ) : (
        <p style={{ margin: 0 }}>{historySummary(entry)}</p>
      )}
      {entry.change === 'updated' && entry.changes.length > 1 ? (
        <ul className={styles.changeList}>
          {entry.changes.map((change, index) => (
            <li key={`${change.field}-${index}`}>
              <ChangeLine change={change} />
            </li>
          ))}
        </ul>
      ) : null}
      <p className={styles.meta} style={{ margin: 0 }}>
        {actorText(entry.actor_id, currentPrincipalId)} · {formatDateTime(entry.created_at)}
      </p>
    </li>
  );
}

export function HistoryTab({ objectId, currentPrincipalId }: { objectId: string; currentPrincipalId: string | null }) {
  const historyQuery = useObjectHistory(objectId, true);

  if (historyQuery.isPending) {
    return (
      <SkeletonRegion label="Loading history">
        <div className={styles.stack}>
          <Skeleton width="70%" height="1rem" />
          <Skeleton width="90%" height="1rem" />
          <Skeleton width="60%" height="1rem" />
        </div>
      </SkeletonRegion>
    );
  }
  if (historyQuery.isError) {
    const info = screenError(historyQuery.error);
    return (
      <ErrorPanel
        title="History could not be loaded."
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void historyQuery.refetch()}
      />
    );
  }

  const history = historyQuery.data;
  if (!history || history.entries.length === 0) {
    return <EmptyState title="No history yet" description="Changes to this record will appear here." />;
  }

  return (
    <div className={styles.stack}>
      {!history.complete ? <p className={styles.note}>Changes before November 2026 were not recorded.</p> : null}
      <ol className={styles.history}>
        {history.entries.map((entry, index) => (
          <HistoryEntry key={`${entry.version}-${index}`} entry={entry} currentPrincipalId={currentPrincipalId} />
        ))}
      </ol>
    </div>
  );
}
