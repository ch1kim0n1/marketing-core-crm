'use client';

import { ErrorPanel } from '@bc/brand';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  captureConnectCallback,
  completeConnectorCallback,
  forgetConnectCallback,
  providerName,
  syncConnector,
  type ConnectorAccount,
} from '../../lib/connectors.ts';
import { ScreenHeader } from '../screens/ScreenHeader.tsx';
import { DocumentTitle } from '../screens/DocumentTitle.tsx';

type CallbackState =
  | { kind: 'working' }
  | { kind: 'done'; account: ConnectorAccount }
  | { kind: 'error'; message: string };

const LINK_INVALID = 'This connection link is not valid or has expired.';
const PROVIDER_DECLINED = 'The provider did not accept the connection. Try Connect again.';
const NOT_CONFIGURED = 'This server is not set up to finish the connection. Ask an admin.';
const TRY_AGAIN = 'The connection could not be finished. Try Connect again.';

function messageForStatus(status: number | null): string {
  if (status === 400 || status === 404) return LINK_INVALID;
  if (status === 503) return NOT_CONFIGURED;
  return TRY_AGAIN;
}

function errorStatus(cause: unknown): number | null {
  return cause !== null && typeof cause === 'object' && 'status' in cause
    ? ((cause as { status?: unknown }).status as number | undefined) ?? null
    : null;
}

export function ConnectCallback() {
  const [state, setState] = useState<CallbackState>({ kind: 'working' });
  const [syncState, setSyncState] = useState<'idle' | 'working' | 'queued' | 'error'>('idle');
  const started = useRef(false);

  const attempt = useCallback(async () => {
    setState({ kind: 'working' });
    const params = captureConnectCallback();
    if (params === null) {
      setState({ kind: 'error', message: LINK_INVALID });
      return;
    }
    // The provider sent the person back with an error instead of a code.
    if (params.error !== null) {
      forgetConnectCallback();
      setState({ kind: 'error', message: PROVIDER_DECLINED });
      return;
    }
    if (params.code === null || params.state === null) {
      forgetConnectCallback();
      setState({ kind: 'error', message: LINK_INVALID });
      return;
    }
    try {
      const account = await completeConnectorCallback({ state: params.state, code: params.code });
      forgetConnectCallback();
      setState({ kind: 'done', account });
    } catch (cause) {
      const status = errorStatus(cause);
      // A spent or expired state never works again, so drop the stored pair.
      if (status === 400 || status === 404) forgetConnectCallback();
      setState({ kind: 'error', message: messageForStatus(status) });
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void attempt();
  }, [attempt]);

  const onSyncNow = async () => {
    if (state.kind !== 'done' || syncState === 'working') return;
    setSyncState('working');
    try {
      await syncConnector(state.account.provider);
      setSyncState('queued');
    } catch {
      setSyncState('error');
    }
  };

  return (
    <div className="bc-stack">
      <ScreenHeader title="Connect" />
      <DocumentTitle title="Connect" />
      {state.kind === 'working' ? <p role="status">Finishing the connection…</p> : null}
      {state.kind === 'done' ? (
        <section className="bc-card bc-stack" aria-label="Connection finished">
          <p role="status">
            {providerName(state.account.provider)} is connected.
          </p>
          <div className="bc-row">
            <Link className="bc-button" href="/settings?tab=connections">
              Open Settings, Connections
            </Link>
            <button
              type="button"
              className="bc-button bc-button-secondary"
              disabled={syncState === 'working' || syncState === 'queued'}
              onClick={() => void onSyncNow()}
            >
              {syncState === 'working' ? 'Starting…' : 'Sync now'}
            </button>
          </div>
          {syncState === 'queued' ? (
            <p role="status">Sync started. Watch it finish under Settings, Connections.</p>
          ) : null}
          {syncState === 'error' ? (
            <p role="alert">The sync could not be started. Try again from Settings, Connections.</p>
          ) : null}
        </section>
      ) : null}
      {state.kind === 'error' ? (
        <ErrorPanel
          title="The connection was not finished."
          message={state.message}
          onRetry={state.message === LINK_INVALID || state.message === PROVIDER_DECLINED ? undefined : () => void attempt()}
        />
      ) : null}
    </div>
  );
}
