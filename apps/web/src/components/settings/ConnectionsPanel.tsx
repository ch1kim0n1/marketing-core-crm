'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ConfirmDialog, EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { memberHasCapability, useAgentPermissions } from '../../lib/agent.ts';
import {
  CONNECTOR_PROVIDERS,
  SYNC_POLL_MS,
  connectProvider,
  disconnectConnector,
  listConnectorProviders,
  listConnectorRuns,
  providerName,
  providerStateLabel,
  runStateLabel,
  syncConnector,
  syncTableLabel,
  type ConnectorProvider,
  type ConnectorProviderInfo,
  type ConnectorSyncRun,
} from '../../lib/connectors.ts';
import { formatDateTime } from '../../lib/settings.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { LoadError, LoadingCard, SectionHeader } from './shared.tsx';

function isActiveRun(run: ConnectorSyncRun): boolean {
  return run.state === 'QUEUED' || run.state === 'RUNNING';
}

function RunTables({ run }: { run: ConnectorSyncRun }) {
  const tables = Object.entries(run.tables ?? {});
  if (tables.length === 0) return <span className="bc-muted">—</span>;
  return (
    <span className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
      {tables.map(([key, table]) => (
        <span key={key} className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
          <Text size="sm">
            {syncTableLabel(key)}: {table.rows.toLocaleString('en-US')} rows
          </Text>
          {table.import_id ? (
            <a className="bc-button bc-button-secondary" href={`/imports/${table.import_id}`}>
              Open import
            </a>
          ) : null}
        </span>
      ))}
    </span>
  );
}

function RunsList({ provider }: { provider: ConnectorProvider }) {
  const runsQuery = useQuery({
    queryKey: ['connector-runs', provider],
    queryFn: () => listConnectorRuns(provider),
    // Poll every SYNC_POLL_MS only while a run is queued or running.
    refetchInterval: (query) =>
      (query.state.data ?? []).some(isActiveRun) ? SYNC_POLL_MS : false,
    retry: false,
  });

  if (runsQuery.isPending) {
    return (
      <Text size="sm" color="secondary">
        Loading sync runs…
      </Text>
    );
  }
  if (runsQuery.isError) {
    return (
      <Text size="sm" color="secondary">
        We could not load the sync runs.
      </Text>
    );
  }
  const runs = runsQuery.data ?? [];
  if (runs.length === 0) {
    return (
      <Text size="sm" color="secondary">
        No syncs yet. Sync now pulls the latest contacts, companies and deals.
      </Text>
    );
  }
  return (
    <div className="bc-table-scroll">
      <table className="bc-data-table">
        <caption className="bc-muted">Recent sync runs for {providerName(provider)}, newest first.</caption>
        <thead>
          <tr>
            <th scope="col">Started</th>
            <th scope="col">State</th>
            <th scope="col">What came in</th>
            <th scope="col">Problem</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.id}>
              <td>{formatDateTime(run.started_at ?? run.created_at)}</td>
              <td>{runStateLabel(run.state)}</td>
              <td>
                <RunTables run={run} />
              </td>
              <td>{run.error ?? <span className="bc-muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProviderCard({
  info,
  canAdmin,
  canSync,
}: {
  info: ConnectorProviderInfo;
  canAdmin: boolean;
  canSync: boolean;
}) {
  const queryClient = useQueryClient();
  const provider = info.provider;
  const name = providerName(provider);
  const account = info.account;
  const connected = account !== null && account.status !== 'disconnected';
  const [pending, setPending] = useState<'connect' | 'sync' | 'disconnect' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['connector-providers'] });
    void queryClient.invalidateQueries({ queryKey: ['connector-runs', provider] });
  };

  const onConnect = async () => {
    if (pending !== null) return;
    setPending('connect');
    setError(null);
    try {
      await connectProvider(provider);
      // The browser leaves for the provider consent page; nothing after this
      // runs until the person comes back through /connect/callback.
    } catch (cause) {
      setError(screenError(cause));
      setPending(null);
    }
  };

  const onSync = async () => {
    if (pending !== null) return;
    setPending('sync');
    setError(null);
    try {
      await syncConnector(provider);
      refresh();
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(null);
    }
  };

  const onDisconnect = async () => {
    if (pending !== null) return;
    setPending('disconnect');
    setError(null);
    try {
      await disconnectConnector(provider);
      setConfirming(false);
      refresh();
    } catch (cause) {
      setError(screenError(cause));
      setConfirming(false);
    } finally {
      setPending(null);
    }
  };

  return (
    <section className="bc-card bc-stack" aria-label={`${name} connection`}>
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <Text size="md" weight="semibold">
          {name}
        </Text>
        <span className="bc-tag">{providerStateLabel(info)}</span>
      </div>
      {account?.display_name ? (
        <Text size="sm" color="secondary">
          Signed in as {account.display_name}
        </Text>
      ) : null}
      {account?.last_sync_at ? (
        <Text size="sm" color="secondary">
          Last sync {formatDateTime(account.last_sync_at)}
          {account.last_sync_status === 'FAILED' ? ' (failed)' : ''}
        </Text>
      ) : null}
      {account?.last_error ? (
        <Text size="sm" color="secondary">
          {account.last_error}
        </Text>
      ) : null}
      {!info.configured ? (
        <Text size="sm" color="secondary">
          This server has no {name} app set up yet, so Connect is not available.
        </Text>
      ) : null}
      <div className="bc-row">
        {!connected ? (
          <button
            type="button"
            className="bc-button"
            disabled={pending !== null || !canAdmin || !info.configured}
            onClick={() => void onConnect()}
          >
            {pending === 'connect' ? 'Opening…' : `Connect ${name}`}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="bc-button"
              disabled={pending !== null || !canSync}
              onClick={() => void onSync()}
            >
              {pending === 'sync' ? 'Starting…' : 'Sync now'}
            </button>
            <button
              type="button"
              className="bc-button bc-button-secondary"
              disabled={pending !== null || !canAdmin}
              onClick={() => setConfirming(true)}
            >
              Disconnect
            </button>
          </>
        )}
      </div>
      {!canAdmin ? (
        <Text size="sm" color="secondary">
          Only workspace admins can connect or disconnect providers.
        </Text>
      ) : null}
      {connected && !canSync && canAdmin ? (
        <Text size="sm" color="secondary">
          Your role cannot start a sync.
        </Text>
      ) : null}
      {error ? (
        <ErrorPanel
          title={
            pending === 'connect' || error.status === 503
              ? `We could not start the ${name} connection.`
              : `The ${name} connection was not changed.`
          }
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      {connected ? <RunsList provider={provider} /> : null}
      <ConfirmDialog
        open={confirming}
        onConfirm={() => void onDisconnect()}
        onCancel={() => setConfirming(false)}
        title={`Disconnect ${name}?`}
        consequence="Business Core stops pulling from this account. Imports already made stay in this workspace."
        confirmLabel={`Disconnect ${name}`}
        cancelLabel="Keep it connected"
        tone="danger"
        busy={pending === 'disconnect'}
      />
    </section>
  );
}

export function ConnectionsPanel() {
  const providersQuery = useQuery({
    queryKey: ['connector-providers'],
    queryFn: listConnectorProviders,
    retry: false,
  });
  const permissions = useAgentPermissions();
  const ownMember = permissions.ownMember;
  // Same fail-open convention as the other settings panels: when the person
  // cannot be identified the controls stay enabled and the API answers 403.
  const canAdmin = permissions.canAdmin;
  const canSync = ownMember === undefined || memberHasCapability(ownMember, 'import:create');

  if (providersQuery.isPending) {
    return <LoadingCard label="Loading connections…" />;
  }
  if (providersQuery.isError) {
    return (
      <LoadError
        error={providersQuery.error}
        title="We could not load the connections."
        onRetry={() => void providersQuery.refetch()}
      />
    );
  }
  const providers = providersQuery.data ?? [];

  return (
    <div className="bc-stack">
      <section className="bc-card bc-stack" aria-label="About connections">
        <SectionHeader
          title="Connections"
          tipLabel="connections"
          tip="Pull contacts, companies and deals from a connected account. Everything lands as a normal import you review before it counts."
        />
        <Text size="sm" color="secondary">
          Read only. Business Core never writes to HubSpot or Pipedrive.
        </Text>
      </section>
      {providers.length === 0 ? (
        <div className="bc-card">
          <EmptyState
            title="No providers listed"
            description="This server did not report any connectors."
          />
        </div>
      ) : (
        CONNECTOR_PROVIDERS.map((provider) => {
          const info = providers.find((item) => item.provider === provider);
          if (!info) return null;
          return (
            <ProviderCard
              key={provider}
              info={info}
              canAdmin={canAdmin}
              canSync={canSync}
            />
          );
        })
      )}
    </div>
  );
}
