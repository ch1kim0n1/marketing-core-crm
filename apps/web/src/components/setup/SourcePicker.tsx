'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  SETUP_IMPORTS_PER_PROVIDER,
  SETUP_MAX_FILES,
  SETUP_MAX_IMPORTS,
  type SetupStage,
} from '../../lib/setup.ts';
import { MAX_UPLOAD_LABEL, SUPPORTED_FORMATS } from '../../lib/wizard.ts';
import type { ConnectorProvider, ConnectorProviderInfo } from '../../lib/connectors.ts';

// The pick screen of /setup: up to ten files plus one checkbox per connected
// provider. Files and providers both become imports, and one run takes at
// most ten imports, so the picker says when the mix is too big.

export type SourcePickerProps = {
  files: File[];
  onFilesChange: (files: File[]) => void;
  providers: ConnectorProviderInfo[];
  selectedProviders: ConnectorProvider[];
  onToggleProvider: (provider: ConnectorProvider, checked: boolean) => void;
  disabled?: boolean;
};

const ACCEPTED = new Set(['.csv', '.json']);

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index).toLowerCase() : '';
}

export function estimatedImports(files: number, providers: number): number {
  return files + providers * SETUP_IMPORTS_PER_PROVIDER;
}

// Local drop zone: the shared FileDrop labels itself with words that are not
// its visible text, which fails the axe name check on this page.
function SetupFileDrop({
  onFiles,
  disabled,
}: {
  onFiles: (files: File[]) => void;
  disabled: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);

  const openPicker = () => {
    if (!disabled) inputRef.current?.click();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPicker();
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (disabled) return;
    const dropped = Array.from(event.dataTransfer.files);
    if (dropped.length > 0) onFiles(dropped);
  };

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      data-drag-active={dragActive || undefined}
      className="bc-dropzone"
      onClick={openPicker}
      onKeyDown={onKeyDown}
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".csv,.json"
        multiple
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          if (picked.length > 0) onFiles(picked);
          event.target.value = '';
        }}
      />
      <Text size="md" color="secondary">
        Drag files here, or press Enter to choose files
      </Text>
      <Text size="sm" color="secondary">
        {`CSV or JSON, up to ${MAX_UPLOAD_LABEL}`}
      </Text>
    </div>
  );
}

export function SourcePicker({
  files,
  onFilesChange,
  providers,
  selectedProviders,
  onToggleProvider,
  disabled = false,
}: SourcePickerProps) {
  const [skipped, setSkipped] = useState(false);

  const handleFiles = (incoming: File[]) => {
    const valid = incoming.filter((file) => ACCEPTED.has(extensionOf(file.name)));
    setSkipped(valid.length < incoming.length);
    const room = SETUP_MAX_FILES - files.length;
    onFilesChange([...files, ...valid.slice(0, Math.max(0, room))]);
  };

  const total = estimatedImports(files.length, selectedProviders.length);
  const overLimit = total > SETUP_MAX_IMPORTS;

  return (
    <div className="bc-stack">
      <div>
        <Text size="md" weight="medium">
          Files
        </Text>
        <Text size="sm" color="secondary">
          Drop up to {SETUP_MAX_FILES} files. Supported formats: {SUPPORTED_FORMATS}. Maximum size:{' '}
          {MAX_UPLOAD_LABEL} each.
        </Text>
      </div>
      <SetupFileDrop
        onFiles={handleFiles}
        disabled={disabled || files.length >= SETUP_MAX_FILES}
      />
      {skipped ? (
        <div className="bc-alert bc-alert-warning" role="alert">
          <Text size="sm">Some files were skipped. Use .csv or .json files.</Text>
        </div>
      ) : null}
      {files.length > 0 ? (
        <ul className="bc-stack" aria-label="Chosen files">
          {files.map((file, index) => (
            <li key={`${file.name}-${index}`} className="bc-row">
              <Text size="sm">{file.name}</Text>
              <Text size="sm" color="secondary">
                {(file.size / 1024).toFixed(0)} KB
              </Text>
              <button
                type="button"
                className="bc-button bc-button-secondary"
                disabled={disabled}
                onClick={() => onFilesChange(files.filter((_, i) => i !== index))}
              >
                Remove {file.name}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <div>
        <Text size="md" weight="medium">
          Connected accounts
        </Text>
        <Text size="sm" color="secondary">
          Tick a provider to pull its contacts, companies and deals too.
        </Text>
      </div>
      <ul className="bc-stack" aria-label="Connected providers">
        {providers.map((info) => {
          const connected = info.account !== null && info.account.status !== 'disconnected';
          return (
            <li key={info.provider} className="bc-row">
              {connected ? (
                <label className="bc-row">
                  <input
                    type="checkbox"
                    checked={selectedProviders.includes(info.provider)}
                    disabled={disabled}
                    onChange={(event) => onToggleProvider(info.provider, event.target.checked)}
                  />
                  <Text size="sm">Also pull from {info.name}</Text>
                </label>
              ) : (
                <Text size="sm" color="secondary">
                  {info.name}:{' '}
                  {info.configured ? 'not connected' : 'not set up on this server'}.{' '}
                  <Link href="/settings?tab=connections">Open Settings, Connections</Link>
                </Text>
              )}
            </li>
          );
        })}
      </ul>

      {overLimit ? (
        <div className="bc-alert bc-alert-warning" role="alert">
          <Text size="sm">
            One setup run takes up to {SETUP_MAX_IMPORTS} imports. Remove a file or untick a
            provider.
          </Text>
        </div>
      ) : null}
    </div>
  );
}

export function stageMessage(stage: SetupStage): string {
  switch (stage) {
    case 'files':
      return 'Creating your imports…';
    case 'sync':
      return 'Waiting for the provider syncs…';
    case 'run':
      return 'Starting the setup run…';
  }
}
