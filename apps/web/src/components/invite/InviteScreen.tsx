'use client';

import { ErrorPanel } from '@bc/brand';
import { useCallback, useEffect, useRef, useState } from 'react';

import { captureInviteToken, forgetInviteToken } from '../../lib/invite.ts';
import { selectWorkspace, invalidateWorkspaces } from '../../lib/auth/workspace.ts';
import { goTo } from '../../lib/auth/navigation.ts';
import { acceptInvitation } from '../../lib/workspace.ts';
import { ScreenHeader } from '../screens/ScreenHeader.tsx';
import { DocumentTitle } from '../screens/DocumentTitle.tsx';

type InviteState =
  | { kind: 'working' }
  | { kind: 'done' }
  | { kind: 'error'; status: number | null; message: string };

function errorForStatus(status: number | null): { status: number | null; message: string } {
  if (status === 404) {
    return { status, message: 'This invitation link is not valid or was already used.' };
  }
  if (status === 403) {
    return {
      status,
      message: 'This invitation is for a different email address. Sign in with the invited email address.',
    };
  }
  if (status === 429) {
    return { status, message: 'Too many tries. Wait a minute and try again.' };
  }
  return { status, message: 'The invitation could not be accepted. Try again.' };
}

export function InviteScreen() {
  const [state, setState] = useState<InviteState>({ kind: 'working' });
  const started = useRef(false);

  const attempt = useCallback(async () => {
    setState({ kind: 'working' });
    const token = captureInviteToken();
    if (token === null) {
      setState({ kind: 'error', ...errorForStatus(404) });
      return;
    }
    try {
      const accepted = await acceptInvitation(token);
      forgetInviteToken();
      selectWorkspace(accepted.workspace_id);
      invalidateWorkspaces();
      setState({ kind: 'done' });
      goTo('/');
    } catch (cause) {
      const status =
        cause !== null && typeof cause === 'object' && 'status' in cause
          ? ((cause as { status?: unknown }).status as number | undefined) ?? null
          : null;
      if (status === 404) forgetInviteToken();
      setState({ kind: 'error', ...errorForStatus(typeof status === 'number' ? status : null) });
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void attempt();
  }, [attempt]);

  return (
    <div className="bc-stack">
      <ScreenHeader title="Invitation" />
      <DocumentTitle title="Invitation" />
      {state.kind === 'working' || state.kind === 'done' ? (
        <p role="status">Opening the workspace…</p>
      ) : null}
      {state.kind === 'error' ? (
        <ErrorPanel
          title="The invitation was not accepted."
          message={state.message}
          details={state.status !== null ? `Status ${state.status}` : undefined}
          onRetry={state.status === 404 ? undefined : () => void attempt()}
        />
      ) : null}
    </div>
  );
}
