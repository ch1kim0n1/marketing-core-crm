'use client';

import { ErrorPanel } from '@bc/brand';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { getAuthMode, getEnvAuthMode } from '../../lib/auth/config.ts';
import type { AuthMode } from '../../lib/auth/config.ts';
import { getAccessToken } from '../../lib/auth/session.ts';
import { captureInviteToken } from '../../lib/invite.ts';
import { captureConnectCallback } from '../../lib/connectors.ts';
import {
  clearWorkspaceSelection,
  decideWorkspaceStep,
  getSelectedWorkspaceId,
  listWorkspaces,
  selectWorkspace,
  WORKSPACE_CREATE_EVENT,
  WORKSPACE_SWITCH_EVENT,
} from '../../lib/auth/workspace.ts';
import type { WorkspaceInfo } from '../../lib/auth/workspace.ts';
import { goTo } from '../../lib/auth/navigation.ts';
import { WorkspaceStep } from './WorkspaceStep.tsx';

import styles from './auth.module.css';

const PUBLIC_PATHS = new Set(['/login', '/auth/callback']);

type Phase = 'checking' | 'ready' | 'pick' | 'create' | 'error';

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname) || pathname.startsWith('/auth/callback');
}

// Gates the app in oidc mode: no valid token means /login, a valid token
// means the workspace is resolved (chosen, created or picked) before any page
// content renders. In mock and dev modes children render untouched.
export function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // Start from the env mode so SSR and hydration agree; the test-only force
  // flag and any runtime override apply after mount.
  const [mode, setMode] = useState<AuthMode>(getEnvAuthMode);
  const [phase, setPhase] = useState<Phase>('checking');
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const resolving = useRef(false);

  useEffect(() => {
    setMode(getAuthMode());
  }, []);

  const resolve = useCallback(async () => {
    if (resolving.current) return;
    resolving.current = true;
    setPhase('checking');
    setError(null);
    // The invite token rides in the URL fragment, which a sign-in redirect
    // would drop. Move it to sessionStorage before any redirect can run.
    if (window.location.pathname === '/invite') captureInviteToken();
    // Same for the connector callback: code and state ride in the query, so
    // move them to sessionStorage before the sign-in redirect can drop them.
    if (window.location.pathname === '/connect/callback') captureConnectCallback();
    try {
      if (getAccessToken() === null) {
        const returnTo = `${window.location.pathname}${window.location.search}`;
        goTo(`/login?next=${encodeURIComponent(returnTo)}`);
        return;
      }
      // The invite page runs before the person belongs to a workspace, so it
      // skips workspace resolution. The token in the URL fragment was already
      // moved to sessionStorage by the page itself.
      if (window.location.pathname === '/invite') {
        setPhase('ready');
        return;
      }
      const list = await listWorkspaces();
      const decision = decideWorkspaceStep(list, getSelectedWorkspaceId());
      if (decision.kind === 'ready') {
        if (getSelectedWorkspaceId() !== decision.workspaceId) {
          selectWorkspace(decision.workspaceId);
        }
        setPhase('ready');
      } else if (decision.kind === 'create') {
        setWorkspaces(list);
        setPhase('create');
      } else {
        setWorkspaces(list);
        setPhase('pick');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load your workspaces.');
      setPhase('error');
    } finally {
      resolving.current = false;
    }
  }, []);

  useEffect(() => {
    if (mode !== 'oidc' || isPublicPath(pathname)) return;
    void resolve();
  }, [mode, pathname, reloadKey, resolve]);

  useEffect(() => {
    if (mode !== 'oidc') return;
    const onSwitch = () => {
      clearWorkspaceSelection();
      setReloadKey((key) => key + 1);
    };
    const onCreate = () => {
      void listWorkspaces()
        .then(setWorkspaces)
        .catch(() => {});
      setPhase('create');
    };
    window.addEventListener(WORKSPACE_SWITCH_EVENT, onSwitch);
    window.addEventListener(WORKSPACE_CREATE_EVENT, onCreate);
    return () => {
      window.removeEventListener(WORKSPACE_SWITCH_EVENT, onSwitch);
      window.removeEventListener(WORKSPACE_CREATE_EVENT, onCreate);
    };
  }, [mode]);

  if (mode !== 'oidc' || isPublicPath(pathname)) return <>{children}</>;

  const finishWith = (id: string) => {
    selectWorkspace(id);
    setPhase('ready');
  };

  if (phase === 'ready') return <>{children}</>;

  if (phase === 'pick') {
    return (
      <main className={styles.page}>
        <WorkspaceStep mode="pick" workspaces={workspaces} onSelect={finishWith} />
      </main>
    );
  }

  if (phase === 'create') {
    return (
      <main className={styles.page}>
        <WorkspaceStep
          mode="create"
          workspaces={workspaces}
          onCreated={(workspace) => finishWith(workspace.id)}
          onCancel={workspaces.length > 0 ? () => setPhase('pick') : undefined}
        />
      </main>
    );
  }

  if (phase === 'error') {
    return (
      <main className={styles.page}>
        <ErrorPanel
          title="Could not load your workspaces"
          message={error ?? 'Something went wrong.'}
          onRetry={() => setReloadKey((key) => key + 1)}
        />
      </main>
    );
  }

  return (
    <main className={styles.page}>
      <p role="status" className={styles.lede}>
        Checking your sign-in
      </p>
    </main>
  );
}
