'use client';

import Link from 'next/link';
import { useState } from 'react';

import { ConfirmDialog } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  formatRunTime,
  recordTypeLabel,
  setupRunStateLabel,
  type SetupRun,
} from '../../lib/setup.ts';
import { statusNeedsReview } from './SetupProgress.tsx';

// The finished view of a setup run: counts, the items that need a person,
// readiness, suggested playbooks, one-click undo and the earlier runs.

export function resultTitle(state: SetupRun['state']): string {
  switch (state) {
    case 'DONE':
      return 'Your CRM is set up';
    case 'NEEDS_REVIEW':
      return 'Almost there: a few things need your eyes';
    case 'FAILED':
      return 'The setup did not finish';
    case 'UNDONE':
      return 'This setup was undone';
    case 'RUNNING':
      return 'Setting up your CRM';
  }
}

export type SetupResultProps = {
  run: SetupRun;
  earlierRuns: SetupRun[];
  onUndo: () => void;
  undoBusy?: boolean;
  onViewRun: (run: SetupRun) => void;
  headingRef?: (node: HTMLHeadingElement | null) => void;
};

export function SetupResult({ run, earlierRuns, onUndo, undoBusy = false, onViewRun, headingRef }: SetupResultProps) {
  const [confirmUndo, setConfirmUndo] = useState(false);
  const undone = run.state === 'UNDONE';
  const reviewItems = run.items.filter(statusNeedsReview);
  const typeEntries = Object.entries(run.summary?.records_by_type ?? {});

  return (
    <div className="bc-stack">
      <div className="bc-card bc-stack">
        <h2 ref={headingRef} tabIndex={-1} style={{ margin: 0 }}>
          {resultTitle(run.state)}
        </h2>
        {undone ? (
          <Text size="sm" color="secondary">
            Everything this run created was rolled back. Records you edited were kept.
          </Text>
        ) : null}
        {run.summary ? (
          <div className="bc-stack">
            <Text size="md" weight="medium">
              {run.summary.imports_complete} of {run.summary.imports_total}{' '}
              {run.summary.imports_total === 1 ? 'import' : 'imports'} complete
            </Text>
            {typeEntries.length > 0 ? (
              <ul>
                {typeEntries.map(([type, count]) => (
                  <li key={type}>
                    <Text size="sm">
                      {recordTypeLabel(type)}: {count}
                    </Text>
                  </li>
                ))}
              </ul>
            ) : (
              <Text size="sm" color="secondary">
                No records were created yet.
              </Text>
            )}
          </div>
        ) : null}
      </div>

      {reviewItems.length > 0 && !undone ? (
        <section className="bc-card bc-stack" aria-labelledby="setup-review-heading">
          <h3 id="setup-review-heading" style={{ margin: 0 }}>
            Needs your eyes
          </h3>
          {reviewItems.map((item) => (
            <div key={item.import_id} className="bc-stack">
              <div className="bc-row">
                <Text size="md" weight="medium">
                  {item.label}
                </Text>
                <Link className="bc-button bc-button-secondary" href={`/imports/${item.import_id}`}>
                  Review
                </Link>
              </div>
              {item.reasons.length > 0 ? (
                <ul>
                  {item.reasons.map((reason) => (
                    <li key={reason}>
                      <Text size="sm" color="secondary">
                        {reason}
                      </Text>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}

      {!undone && run.items.some((item) => item.status === 'complete' && item.notes.length > 0) ? (
        <section className="bc-card bc-stack" aria-labelledby="setup-notes-heading">
          <h3 id="setup-notes-heading" style={{ margin: 0 }}>
            Good to know
          </h3>
          {run.items
            .filter((item) => item.status === 'complete' && item.notes.length > 0)
            .map((item) => (
              <div key={item.import_id} className="bc-stack">
                <Text size="md" weight="medium">
                  {item.label}
                </Text>
                <ul>
                  {item.notes.map((note) => (
                    <li key={note}>
                      <Text size="sm" color="secondary">
                        {note}
                      </Text>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
        </section>
      ) : null}

      {run.readiness && !undone ? (
        <section className="bc-card bc-stack" aria-labelledby="setup-readiness-heading">
          <h3 id="setup-readiness-heading" style={{ margin: 0 }}>
            Readiness
          </h3>
          <Text size="md">{run.readiness.overall_label}</Text>
          <div>
            <Link className="bc-button bc-button-secondary" href="/readiness">
              Open readiness
            </Link>
          </div>
        </section>
      ) : null}

      {run.suggestions.length > 0 && !undone ? (
        <section className="bc-card bc-stack" aria-labelledby="setup-suggestions-heading">
          <h3 id="setup-suggestions-heading" style={{ margin: 0 }}>
            Suggested playbooks
          </h3>
          <ul>
            {run.suggestions.map((suggestion) => (
              <li key={suggestion.playbook_key} className="bc-stack">
                <div className="bc-row">
                  <Text size="md" weight="medium">
                    {suggestion.title}
                  </Text>
                  <Link className="bc-button bc-button-secondary" href="/playbooks">
                    Open playbooks
                  </Link>
                </div>
                <Text size="sm" color="secondary">
                  {suggestion.reason}
                </Text>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {!undone && (run.state === 'DONE' || run.state === 'NEEDS_REVIEW') ? (
        <div className="bc-row">
          <button type="button" className="bc-button bc-button-secondary" onClick={() => setConfirmUndo(true)}>
            Undo everything
          </button>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmUndo}
        onCancel={() => setConfirmUndo(false)}
        onConfirm={() => {
          setConfirmUndo(false);
          onUndo();
        }}
        title="Undo this setup?"
        consequence="Every import this run created will be rolled back and records you have not edited will be removed. Records you edited are kept."
        confirmLabel="Undo everything"
        cancelLabel="Keep it"
        tone="danger"
        busy={undoBusy}
      />

      {earlierRuns.length > 0 ? (
        <section className="bc-card bc-stack" aria-labelledby="setup-earlier-heading">
          <h3 id="setup-earlier-heading" style={{ margin: 0 }}>
            Earlier runs
          </h3>
          <ul>
            {earlierRuns.map((earlier) => (
              <li key={earlier.id} className="bc-row">
                <Text size="sm">{formatRunTime(earlier.created_at)}</Text>
                <span className="bc-tag">{setupRunStateLabel(earlier.state)}</span>
                <button type="button" className="bc-button bc-button-secondary" onClick={() => onViewRun(earlier)}>
                  View
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
