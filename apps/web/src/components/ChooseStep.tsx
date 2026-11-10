'use client';

import Link from 'next/link';
import { useState } from 'react';

import { FIXTURES } from '../mocks/fixtures.ts';
import { startImport, useStartImport } from '../lib/useImport.ts';
import { MAX_UPLOAD_LABEL, SUPPORTED_FORMATS, WIZARD_STEPS, type ApiErrorInfo } from '../lib/wizard.ts';
import { WizardShell } from './WizardShell.tsx';
import { FileDrop } from '@bc/ui';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

function stepperSteps(current: 'choose' | 'upload' | 'inspect' | 'map' | 'done') {
  const order = ['choose', 'upload', 'inspect', 'map'] as const;
  const index = order.indexOf(current === 'done' ? 'map' : current);
  return WIZARD_STEPS.map((step, i) => ({
    key: step.key,
    label: step.label,
    state: (i < index ? 'completed' : i === index ? 'current' : 'pending') as
      | 'completed'
      | 'current'
      | 'pending',
  }));
}

export function stepStatesFor(current: 'choose' | 'upload' | 'inspect' | 'map' | 'done') {
  return stepperSteps(current);
}

export function ChooseStep() {
  const { goToImport } = useStartImport();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [mode, setMode] = useState<'menu' | 'upload'>('menu');

  const loadSample = async (key: string) => {
    const fixture = FIXTURES.find((item) => item.key === key);
    if (!fixture) return;
    setPending(key);
    setError(null);
    const result = await startImport({
      filename: fixture.filename,
      sizeBytes: fixture.sizeBytes,
      sha256: fixture.profile.artifact_sha256,
    });
    setPending(null);
    if (result.ok) {
      goToImport(result.importId);
    } else {
      setError(result.error);
    }
  };

  if (mode === 'upload') {
    return (
      <WizardShell
        steps={stepStatesFor('upload')}
        title="Upload a file"
        description={`Drop a file here or pick one. Supported formats: ${SUPPORTED_FORMATS}. Maximum size: ${MAX_UPLOAD_LABEL}.`}
      >
        <UploadPanel
          onBack={() => setMode('menu')}
          onDone={(importId) => goToImport(importId)}
        />
      </WizardShell>
    );
  }

  return (
    <WizardShell
      steps={stepStatesFor('choose')}
      title="Bring your data into Business Core"
      description="Pick how to start. You can review everything before anything is imported."
    >
      {error ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{error.message}</Text>
        </div>
      ) : null}
      <div className="bc-grid">
        <button type="button" className="bc-choice" onClick={() => setMode('upload')}>
          <Text size="md" weight="medium">
            Import a file
          </Text>
          <Text size="sm" color="secondary">
            Upload a CSV or JSON export from your current tools.
          </Text>
        </button>
        <div className="bc-card bc-stack">
          <Text size="md" weight="medium">
            Try a sample
          </Text>
          <Text size="sm" color="secondary">
            Load a synthetic fixture to see how the import wizard works.
          </Text>
          <div className="bc-row">
            {FIXTURES.filter((fixture) => !fixture.profileError).map((fixture) => (
              <button
                key={fixture.key}
                type="button"
                className="bc-button bc-button-secondary"
                disabled={pending !== null}
                onClick={() => void loadSample(fixture.key)}
              >
                {pending === fixture.key ? 'Loading…' : fixture.displayName}
              </button>
            ))}
          </div>
          <div className="bc-row">
            {FIXTURES.filter((fixture) => fixture.profileError).map((fixture) => (
              <button
                key={fixture.key}
                type="button"
                className="bc-button bc-button-secondary"
                disabled={pending !== null}
                onClick={() => void loadSample(fixture.key)}
              >
                {pending === fixture.key ? 'Loading…' : 'Malformed JSON (fails)'}
              </button>
            ))}
          </div>
        </div>
        <Link className="bc-choice" href="/workspace">
          <Text size="md" weight="medium">
            Start blank
          </Text>
          <Text size="sm" color="secondary">
            Open an empty workspace and import later.
          </Text>
        </Link>
      </div>
    </WizardShell>
  );
}

export function UploadPanel({
  onBack,
  onDone,
}: {
  onBack?: () => void;
  onDone: (importId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState('');
  const [error, setError] = useState<ApiErrorInfo | null>(null);

  const handleFiles = async (files: File[]) => {
    const file = files[0];
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    setStage('Checking file…');
    const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')).toLowerCase() : '';
    if (ext !== '.csv' && ext !== '.json') {
      setError({ code: 'VALIDATION_ERROR', message: 'Supported formats are .csv and .json.' });
      setBusy(false);
      return;
    }
    setStage('Computing checksum…');
    const result = await startImport({ filename: file.name, sizeBytes: file.size, file });
    setBusy(false);
    setStage('');
    if (result.ok) {
      onDone(result.importId);
    } else {
      setError(result.error);
    }
  };

  const simulateOversize = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await startImport({
      filename: 'oversize-export.csv',
      sizeBytes: 26 * 1024 * 1024,
      sha256: 'a'.repeat(64),
    });
    setBusy(false);
    if (result.ok) {
      onDone(result.importId);
    } else {
      setError(result.error);
    }
  };

  return (
    <div className="bc-stack">
      {error ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm" weight="medium">
            Upload failed: {error.code}
          </Text>
          <Text size="sm">{error.message}</Text>
        </div>
      ) : null}
      {busy ? (
        <div className="bc-alert bc-alert-info" role="status">
          <Text size="sm">{stage || 'Uploading…'}</Text>
        </div>
      ) : null}
      <FileDrop
        onFiles={(files) => void handleFiles(files)}
        accept=".csv,.json"
        disabled={busy}
        hint={`CSV or JSON, up to ${MAX_UPLOAD_LABEL}`}
      />
      <div className="bc-row">
        {onBack ? (
          <button type="button" className="bc-button bc-button-secondary" onClick={onBack}>
            Back
          </button>
        ) : null}
        <button type="button" className="bc-button bc-button-secondary" disabled={busy} onClick={() => void simulateOversize()}>
          Simulate a file over {MAX_UPLOAD_LABEL}
        </button>
      </div>
    </div>
  );
}

