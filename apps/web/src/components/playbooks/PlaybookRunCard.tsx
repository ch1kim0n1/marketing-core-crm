'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import { ConfirmDialog } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { recordTypeLabel } from '../../lib/crm.ts';
import { formatDateTime } from '../../lib/settings.ts';
import {
  cancelPlaybookRun,
  playbookRunStateLabel,
  setPlaybookRunStep,
  type PlaybookRun,
  type PlaybookRunStep,
} from '../../lib/playbooks.ts';
import { errorMessage, screenError } from '../../lib/screens/errors.ts';

// One playbook run as a checklist card. Ticking a step updates optimistically
// and rolls back when the API says no, so the list never shows a tick that did
// not stick.

function doneSignature(steps: readonly PlaybookRunStep[]): string {
  return steps.map((step) => (step.done ? '1' : '0')).join('');
}

export type PlaybookRunCardProps = {
  run: PlaybookRun;
  onChanged?: (run: PlaybookRun) => void;
};

export function PlaybookRunCard({ run, onChanged }: PlaybookRunCardProps) {
  const [steps, setSteps] = useState<PlaybookRunStep[]>(run.steps);
  const [tickError, setTickError] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);

  // Resync when the server copy changes underneath us (refetch, another tab
  // is out of scope for the mock). The done-signature keeps an in-flight
  // optimistic tick from being clobbered by an unrelated rerender.
  const signature = doneSignature(run.steps);
  useEffect(() => {
    setSteps(run.steps);
  }, [run.id, run.state, signature]);

  const open = run.state === 'OPEN';

  const toggle = async (index: number, done: boolean) => {
    if (!open || busy) return;
    const previous = steps;
    const now = new Date().toISOString();
    const next = steps.map((step, i) =>
      i === index ? { ...step, done, done_by: done ? step.done_by : null, done_at: done ? now : null } : step,
    );
    setSteps(next);
    setTickError(null);
    try {
      const updated = await setPlaybookRunStep(run.id, index, done);
      setSteps(updated.steps);
      onChanged?.(updated);
    } catch (error) {
      setSteps(previous);
      setTickError(errorMessage(screenError(error)));
    }
  };

  const stop = async () => {
    setBusy(true);
    setStopError(null);
    try {
      const updated = await cancelPlaybookRun(run.id);
      setConfirmStop(false);
      onChanged?.(updated);
    } catch (error) {
      setStopError(errorMessage(screenError(error)));
    } finally {
      setBusy(false);
    }
  };

  const doneCount = steps.filter((step) => step.done).length;

  return (
    <li className="bc-card bc-stack">
      <div className="bc-row">
        <Text size="md" weight="medium">
          {run.playbook_title}
        </Text>
        <span className="bc-tag">{playbookRunStateLabel(run.state)}</span>
        <Link href={`/workspace?record=${run.object_id}`}>{run.object_label}</Link>
        <Text size="sm" color="secondary">
          {recordTypeLabel(run.object_type)}
        </Text>
      </div>
      <Text size="sm" color="secondary">
        {doneCount} of {steps.length} steps done
        {run.due_at ? ` · due ${formatDateTime(run.due_at)}` : ''}
      </Text>
      <ul className="bc-stack" style={{ gap: 'var(--t-spacing-2)', listStyle: 'none', margin: 0, padding: 0 }}>
        {steps.map((step, index) => (
          <li key={`${run.id}-${index}`}>
            <label className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
              <input
                type="checkbox"
                checked={step.done}
                disabled={!open || busy}
                onChange={(event) => void toggle(index, event.target.checked)}
              />
              <span className="bc-stack" style={{ gap: '0.125rem' }}>
                <Text size="sm" color={step.done ? 'secondary' : undefined}>
                  {step.title}
                </Text>
                {step.detail ? (
                  <Text size="sm" color="secondary">
                    {step.detail}
                  </Text>
                ) : null}
                {step.done && step.done_at ? (
                  <Text size="sm" color="secondary">
                    Done {formatDateTime(step.done_at)}
                  </Text>
                ) : null}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {tickError ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{tickError}</Text>
        </div>
      ) : null}
      {stopError ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{stopError}</Text>
        </div>
      ) : null}
      {open ? (
        <div className="bc-row">
          <button type="button" className="bc-button bc-button-secondary" onClick={() => setConfirmStop(true)}>
            Stop
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmStop}
        onCancel={() => setConfirmStop(false)}
        onConfirm={() => void stop()}
        title="Stop this playbook?"
        consequence="The checklist will be marked stopped. Steps you already ticked stay as they are."
        confirmLabel="Stop playbook"
        cancelLabel="Keep going"
        tone="danger"
        busy={busy}
      />
    </li>
  );
}
