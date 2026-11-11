'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { Dialog, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { getWorkspaceId } from '../../lib/api.ts';
import { clearWorkspaceSelection, getWorkspaceDisplayName, invalidateWorkspaces } from '../../lib/auth/workspace.ts';
import { goTo } from '../../lib/auth/navigation.ts';
import { formatDateTime } from '../../lib/settings.ts';
import { deleteWorkspace, getRetentionPolicy, type RetentionPolicy } from '../../lib/workspace.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { LoadError, LoadingCard, SectionHeader } from './shared.tsx';

function retentionLines(policy: RetentionPolicy): string[] {
  const lines = [
    `Uploaded files are kept for ${policy.upload_days} days, then removed.`,
    `The activity log is kept for ${policy.audit_days} days.`,
    `When a workspace is deleted, its data is removed after ${policy.purge_days} days.`,
  ];
  if (policy.uploads_pending_removal === 0) {
    lines.push('No uploaded files are waiting to be removed.');
  } else {
    lines.push(
      `${policy.uploads_pending_removal} uploaded ${policy.uploads_pending_removal === 1 ? 'file is' : 'files are'} waiting to be removed.`,
    );
    if (policy.oldest_upload_at) {
      lines.push(`The oldest waiting upload is from ${formatDateTime(policy.oldest_upload_at)}.`);
    }
  }
  return lines;
}

function WorkspaceFacts({ name, id, policy }: { name: string; id: string; policy: RetentionPolicy }) {
  return (
    <section className="bc-card bc-stack" aria-label="Workspace facts">
      <SectionHeader
        title="Workspace"
        tipLabel="workspace"
        tip="The name people see and how long data is kept in this workspace."
      />
      <Text size="md" weight="semibold">
        {name}
      </Text>
      <Text size="sm" color="secondary">
        Workspace id: {id}
      </Text>
      <ul className="bc-stack" style={{ margin: 0, paddingInlineStart: '1.25rem' }}>
        {retentionLines(policy).map((line) => (
          <li key={line}>
            <Text size="sm">{line}</Text>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DeleteWorkspace({ name, purgeDays }: { name: string; purgeDays: number }) {
  const [open, setOpen] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const matches = confirmName === name;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !matches) return;
    setPending(true);
    setError(null);
    try {
      await deleteWorkspace(await getWorkspaceId(), confirmName);
      // The workspace is gone: drop the stored choice and reload so the app
      // resolves workspaces again and lands on the picker.
      clearWorkspaceSelection();
      invalidateWorkspaces();
      goTo('/');
    } catch (cause) {
      setError(screenError(cause));
      setPending(false);
    }
  };

  return (
    <section className="bc-card bc-stack" aria-label="Delete workspace">
      <SectionHeader
        title="Delete workspace"
        tipLabel="delete workspace"
        tip="Permanently removes this workspace and everything in it. This cannot be undone."
      />
      <Text size="sm" color="secondary">
        Deleting {name} removes every record, import, file and setting in it. The data is fully
        removed {purgeDays} days after you confirm.
      </Text>
      <div className="bc-row">
        <button type="button" className="bc-button bc-button-secondary" onClick={() => setOpen(true)}>
          Delete workspace
        </button>
      </div>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Delete ${name}?`}
        description="This cannot be undone."
        size="md"
      >
        <form className="bc-stack" onSubmit={(event) => void submit(event)}>
          <Text size="sm">
            Every record, import, uploaded file, API key and webhook in {name} is removed. The data
            is fully deleted {purgeDays} days after confirmation.
          </Text>
          <label className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
            <span className="bc-muted">
              <Text size="sm">Type the workspace name to confirm</Text>
            </span>
            <input
              className="bc-input"
              type="text"
              value={confirmName}
              autoComplete="off"
              data-autofocus
              onChange={(event) => setConfirmName(event.target.value)}
            />
          </label>
          {error ? (
            <ErrorPanel
              title="The workspace was not deleted."
              message={errorMessage(error)}
              details={errorDetails(error)}
            />
          ) : null}
          <div className="bc-row">
            <button type="submit" className="bc-button" disabled={pending || !matches}>
              {pending ? 'Deleting…' : 'Delete workspace'}
            </button>
            <button
              type="button"
              className="bc-button bc-button-secondary"
              disabled={pending}
              onClick={() => setOpen(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}

export function WorkspacePanel() {
  const workspaceQuery = useQuery({
    queryKey: ['workspace-identity'],
    queryFn: async () => ({ id: await getWorkspaceId(), name: await getWorkspaceDisplayName() }),
    retry: false,
  });
  const retentionQuery = useQuery({
    queryKey: ['workspace-retention'],
    queryFn: getRetentionPolicy,
    retry: false,
  });

  if (workspaceQuery.isPending || retentionQuery.isPending) {
    return <LoadingCard label="Loading the workspace…" />;
  }
  if (workspaceQuery.isError) {
    return (
      <LoadError
        error={workspaceQuery.error}
        title="We could not load the workspace."
        onRetry={() => void workspaceQuery.refetch()}
      />
    );
  }
  if (retentionQuery.isError) {
    return (
      <LoadError
        error={retentionQuery.error}
        title="We could not load the retention details."
        onRetry={() => void retentionQuery.refetch()}
      />
    );
  }
  const workspace = workspaceQuery.data;
  const policy = retentionQuery.data;
  if (!workspace || !policy) return null;

  return (
    <div className="bc-stack">
      <WorkspaceFacts name={workspace.name} id={workspace.id} policy={policy} />
      <DeleteWorkspace name={workspace.name} purgeDays={policy.purge_days} />
    </div>
  );
}
