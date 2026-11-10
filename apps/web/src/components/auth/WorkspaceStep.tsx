'use client';

import { ErrorPanel } from '@bc/brand';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { createWorkspace, WORKSPACE_LIMIT } from '../../lib/auth/workspace.ts';
import type { WorkspaceInfo } from '../../lib/auth/workspace.ts';
import { getTokenClaims } from '../../lib/auth/session.ts';

import styles from './auth.module.css';

export type WorkspaceStepProps = {
  mode: 'pick' | 'create';
  workspaces?: WorkspaceInfo[];
  onSelect?: (id: string) => void;
  onCreated?: (workspace: WorkspaceInfo) => void;
  onCancel?: () => void;
};

function suggestedName(): string {
  const claims = getTokenClaims();
  if (claims.name) return claims.name;
  if (claims.email) return claims.email.split('@')[0] ?? '';
  return '';
}

// Workspace choice after sign-in. Pick mode is a radio list with a Continue
// button (arrow keys move between options). Create mode is a single-field
// form submitted with Enter.
export function WorkspaceStep({
  mode,
  workspaces = [],
  onSelect,
  onCreated,
  onCancel,
}: WorkspaceStepProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState(suggestedName);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (mode === 'pick') {
    return (
      <section className={styles.card} aria-labelledby="bc-workspace-pick-title">
        <h1 className={styles.title} id="bc-workspace-pick-title">
          Choose a workspace
        </h1>
        <p className={styles.lede}>You belong to more than one workspace. Pick the one to open.</p>
        <div className={styles.workspaceList} role="radiogroup" aria-label="Workspaces">
          {workspaces.map((workspace) => (
            <label key={workspace.id} className={styles.workspaceOption}>
              <input
                type="radio"
                name="bc-workspace"
                value={workspace.id}
                checked={selectedId === workspace.id}
                onChange={() => setSelectedId(workspace.id)}
              />
              <span>
                <span className={styles.workspaceName}>{workspace.name}</span>
                {workspace.created_at !== '' ? (
                  <span className={styles.workspaceMeta}>
                    {' '}
                    Created {new Date(workspace.created_at).toLocaleDateString()}
                  </span>
                ) : null}
              </span>
            </label>
          ))}
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className="bc-button"
            disabled={selectedId === null}
            onClick={() => {
              if (selectedId !== null) onSelect?.(selectedId);
            }}
          >
            Continue
          </button>
          {onCancel !== undefined ? (
            <button type="button" className="bc-button bc-button-secondary" onClick={onCancel}>
              Back
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = name.trim();
    if (trimmed === '') {
      setError('Enter a workspace name.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const workspace = await createWorkspace(trimmed);
      onCreated?.(workspace);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the workspace.');
      setSubmitting(false);
    }
  };

  return (
    <section className={styles.card} aria-labelledby="bc-workspace-create-title">
      <h1 className={styles.title} id="bc-workspace-create-title">
        Create your workspace
      </h1>
      <p className={styles.lede}>
        A workspace holds your contacts, deals and imports. You can belong to up to{' '}
        {WORKSPACE_LIMIT}.
      </p>
      {error !== null ? (
        <ErrorPanel
          title="The workspace was not created"
          message={error}
          onRetry={() => void submit()}
          retryLabel="Try again"
        />
      ) : null}
      <form
        className={styles.field}
        onSubmit={(event) => void submit(event)}
      >
        <label className={styles.label} htmlFor="bc-workspace-name">
          Workspace name
        </label>
        <input
          id="bc-workspace-name"
          className="bc-input"
          type="text"
          value={name}
          maxLength={80}
          autoComplete="organization"
          disabled={submitting}
          onChange={(event) => setName(event.target.value)}
        />
        <span className={styles.hint}>Up to 80 characters.</span>
        <div className={styles.actions}>
          <button type="submit" className="bc-button" disabled={submitting}>
            {submitting ? 'Creating…' : 'Create workspace'}
          </button>
          {onCancel !== undefined ? (
            <button
              type="button"
              className="bc-button bc-button-secondary"
              disabled={submitting}
              onClick={onCancel}
            >
              Back
            </button>
          ) : null}
        </div>
      </form>
    </section>
  );
}
