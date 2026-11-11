'use client';

import { useState } from 'react';

import { Dialog } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  createPlaybook,
  playbookKeyFromTitle,
  updatePlaybook,
  type Playbook,
  type PlaybookAppliesTo,
  type PlaybookStepInput,
} from '../../lib/playbooks.ts';
import { errorMessage, screenError } from '../../lib/screens/errors.ts';

// The two library dialogs: add a playbook (title, who it is for, one step per
// line) and edit a playbook's steps the same way.

const APPLIES_OPTIONS: { value: PlaybookAppliesTo; label: string }[] = [
  { value: null, label: 'Any record' },
  { value: 'contact', label: 'Contacts' },
  { value: 'company', label: 'Companies' },
  { value: 'deal', label: 'Deals' },
  { value: 'campaign', label: 'Campaigns' },
];

function stepsFromText(text: string): PlaybookStepInput[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((title) => ({ title }));
}

function stepsToText(playbook: Playbook): string {
  return playbook.steps.map((step) => step.title).join('\n');
}

export function AddPlaybookDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (playbook: Playbook) => void;
}) {
  const [title, setTitle] = useState('');
  const [appliesTo, setAppliesTo] = useState<PlaybookAppliesTo>(null);
  const [stepsText, setStepsText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setTitle('');
    setAppliesTo(null);
    setStepsText('');
    setError(null);
  };

  const submit = async () => {
    const steps = stepsFromText(stepsText);
    if (title.trim() === '' || steps.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const playbook = await createPlaybook({
        key: playbookKeyFromTitle(title),
        title: title.trim(),
        applies_to: appliesTo,
        steps,
      });
      reset();
      onCreated(playbook);
      onClose();
    } catch (err) {
      setError(errorMessage(screenError(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => {
        reset();
        onClose();
      }}
      title="Add a playbook"
      description="A checklist a person can start on a record. Write one step per line."
      size="md"
    >
      <form
        className="bc-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="playbook-title">
            <Text size="sm" weight="medium">
              Title
            </Text>
          </label>
          <input
            id="playbook-title"
            className="bc-input"
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={120}
            required
          />
        </div>
        <div>
          <label htmlFor="playbook-applies">
            <Text size="sm" weight="medium">
              Applies to
            </Text>
          </label>
          <select
            id="playbook-applies"
            className="bc-select"
            value={appliesTo ?? ''}
            onChange={(event) =>
              setAppliesTo((event.target.value || null) as PlaybookAppliesTo)
            }
          >
            {APPLIES_OPTIONS.map((option) => (
              <option key={option.label} value={option.value ?? ''}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="playbook-steps">
            <Text size="sm" weight="medium">
              Steps, one per line
            </Text>
          </label>
          <textarea
            id="playbook-steps"
            className="bc-input"
            rows={6}
            value={stepsText}
            onChange={(event) => setStepsText(event.target.value)}
            placeholder={'Read the record\nCheck for duplicates\nSend a short reply'}
            required
          />
        </div>
        {error ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">{error}</Text>
          </div>
        ) : null}
        <div className="bc-row">
          <button type="submit" className="bc-button" disabled={busy}>
            {busy ? 'Adding…' : 'Add playbook'}
          </button>
          <button
            type="button"
            className="bc-button bc-button-secondary"
            onClick={() => {
              reset();
              onClose();
            }}
            disabled={busy}
          >
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function EditStepsDialog({
  playbook,
  onClose,
  onSaved,
}: {
  playbook: Playbook | null;
  onClose: () => void;
  onSaved: (playbook: Playbook) => void;
}) {
  const [stepsText, setStepsText] = useState('');
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Seed the textarea when a different playbook opens the dialog.
  if (playbook && loadedFor !== playbook.id) {
    setLoadedFor(playbook.id);
    setStepsText(stepsToText(playbook));
    setError(null);
  }
  if (!playbook && loadedFor !== null) {
    setLoadedFor(null);
    setStepsText('');
    setError(null);
  }

  const submit = async () => {
    if (!playbook || busy) return;
    const steps = stepsFromText(stepsText);
    if (steps.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await updatePlaybook(playbook.id, { steps });
      onSaved(updated);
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
      title={playbook ? `Edit steps: ${playbook.title}` : 'Edit steps'}
      description="Runs already started keep their own copy of the steps."
      size="md"
    >
      <form
        className="bc-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="playbook-edit-steps">
            <Text size="sm" weight="medium">
              Steps, one per line
            </Text>
          </label>
          <textarea
            id="playbook-edit-steps"
            className="bc-input"
            rows={8}
            value={stepsText}
            onChange={(event) => setStepsText(event.target.value)}
            required
          />
        </div>
        {error ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">{error}</Text>
          </div>
        ) : null}
        <div className="bc-row">
          <button type="submit" className="bc-button" disabled={busy}>
            {busy ? 'Saving…' : 'Save steps'}
          </button>
          <button type="button" className="bc-button bc-button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}


