'use client';

import { useEffect, useRef, useState } from 'react';

import { getAuthMode } from '../../lib/auth/config.ts';
import { getAccessToken, getTokenClaims, signOut } from '../../lib/auth/session.ts';
import {
  getWorkspaceDisplayName,
  listWorkspaces,
  WORKSPACE_CHANGED_EVENT,
  WORKSPACE_CREATE_EVENT,
  WORKSPACE_LIMIT,
  WORKSPACE_SWITCH_EVENT,
} from '../../lib/auth/workspace.ts';
import { usePopup } from '../shell/usePopup.ts';
import shellStyles from '../shell/shell.module.css';

import styles from './auth.module.css';

// Account menu in the header (oidc mode only): workspace name on the button,
// a popover with who is signed in, workspace switching and sign out.
export function AccountMenu() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, close, rootRef } = usePopup(triggerRef);
  const [mounted, setMounted] = useState(false);
  const [workspaceName, setWorkspaceName] = useState('Workspace');
  const [canCreate, setCanCreate] = useState(false);
  const [person, setPerson] = useState('');

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted || getAuthMode() !== 'oidc' || getAccessToken() === null) return;
    const claims = getTokenClaims();
    setPerson(claims.name ?? claims.email ?? 'Signed in');
    const refresh = () => {
      void getWorkspaceDisplayName().then(setWorkspaceName);
      void listWorkspaces()
        .then((list) => setCanCreate(list.length < WORKSPACE_LIMIT))
        .catch(() => setCanCreate(false));
    };
    refresh();
    window.addEventListener(WORKSPACE_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(WORKSPACE_CHANGED_EVENT, refresh);
  }, [mounted]);

  if (!mounted || getAuthMode() !== 'oidc' || getAccessToken() === null) return null;

  const switchWorkspace = () => {
    close();
    window.dispatchEvent(new Event(WORKSPACE_SWITCH_EVENT));
  };

  const createWorkspace = () => {
    close();
    window.dispatchEvent(new Event(WORKSPACE_CREATE_EVENT));
  };

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className={shellStyles.iconButton}
        aria-expanded={open}
        aria-controls="bc-account-panel"
        aria-label={`Account: ${workspaceName}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.accountLabel}>{workspaceName}</span>
      </button>
      {open ? (
        <div id="bc-account-panel" className={shellStyles.popover} role="region" aria-label="Account">
          <p className={styles.accountName}>{person}</p>
          <button type="button" className={shellStyles.popoverItem} onClick={switchWorkspace}>
            Switch workspace
          </button>
          {canCreate ? (
            <button type="button" className={shellStyles.popoverItem} onClick={createWorkspace}>
              New workspace
            </button>
          ) : null}
          <button type="button" className={shellStyles.popoverItem} onClick={signOut}>
            Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}
