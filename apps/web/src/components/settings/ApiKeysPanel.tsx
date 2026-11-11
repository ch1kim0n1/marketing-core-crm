'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ConfirmDialog, CopyButton, Dialog, EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
  type ApiKey,
  type ApiKeyCreated,
  type ApiKeyScope,
} from '../../lib/integrations/api.ts';
import { API_KEY_SCOPE_HINTS, API_KEY_SCOPE_LABELS } from '../../lib/integrations/words.ts';
import { formatDateTime } from '../../lib/settings.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { LoadError, LoadingCard, SectionHeader } from './shared.tsx';

function CreateKeyForm({
  onCreated,
  onCancel,
}: {
  onCreated: (created: ApiKeyCreated) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [scope, setScope] = useState<ApiKeyScope>('read');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const submit = async () => {
    if (pending) return;
    const trimmed = name.trim();
    if (trimmed === '') {
      setError({ code: 'VALIDATION_ERROR', message: 'Give the key a name.' });
      return;
    }
    setPending(true);
    setError(null);
    try {
      onCreated(await createApiKey({ name: trimmed, scope }));
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="bc-stack"
      aria-label="Create an API key"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Key name</Text>
        </span>
        <input
          className="bc-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Reporting script"
          maxLength={80}
          data-autofocus
        />
      </label>
      <fieldset className="bc-stack" style={{ border: 'none', margin: 0, padding: 0 }}>
        <legend className="bc-muted">
          <Text size="sm">Access</Text>
        </legend>
        {(['read', 'write'] as const).map((item) => (
          <label key={item} className="bc-row">
            <input
              type="radio"
              name="api-key-scope"
              checked={scope === item}
              onChange={() => setScope(item)}
            />
            <span className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
              <Text size="sm">{API_KEY_SCOPE_LABELS[item]}</Text>
              <Text size="xs" color="secondary">
                {API_KEY_SCOPE_HINTS[item]}
              </Text>
            </span>
          </label>
        ))}
      </fieldset>
      {error ? (
        <ErrorPanel
          title="The key was not created."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      <div className="bc-row">
        <button type="submit" className="bc-button" disabled={pending}>
          {pending ? 'Creating…' : 'Create key'}
        </button>
        <button type="button" className="bc-button bc-button-secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function CreatedKeyPanel({ created, onDone }: { created: ApiKeyCreated; onDone: () => void }) {
  return (
    <div className="bc-stack">
      <Text size="sm">
        Copy this key now. You will not see it again.
      </Text>
      <div className="bc-row">
        <code className="bc-input" style={{ flex: 1, overflowWrap: 'anywhere' }}>
          {created.secret}
        </code>
        <CopyButton value={created.secret} label="Copy API key" display="text" />
      </div>
      <div className="bc-card" style={{ background: 'var(--t-background-primary)' }}>
        <Text size="sm" weight="medium">
          Example request
        </Text>
        <pre
          style={{
            fontSize: 'var(--t-font-size-xs)',
            margin: 0,
            overflowWrap: 'anywhere',
            whiteSpace: 'pre-wrap',
          }}
        >
          {`curl https://your-business-core.example/v1/objects \\\n  -H "Authorization: Bearer ${created.prefix}_…"`}
        </pre>
      </div>
      <div className="bc-row">
        <button type="button" className="bc-button" onClick={onDone} data-autofocus>
          Done
        </button>
      </div>
    </div>
  );
}

function KeyTable({
  keys,
  onRevoke,
}: {
  keys: ApiKey[];
  onRevoke: (key: ApiKey) => void;
}) {
  return (
    <section className="bc-card" aria-label="API keys">
      <div className="bc-table-scroll">
      <table className="bc-data-table">
        <caption className="bc-muted">Keys that outside tools can use to reach this workspace.</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Key</th>
            <th scope="col">Access</th>
            <th scope="col">Created</th>
            <th scope="col">Last used</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="bc-muted">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => {
            const revoked = key.revoked_at !== null;
            return (
              <tr key={key.id} style={revoked ? { opacity: 0.6 } : undefined}>
                <td>{key.name}</td>
                <td>
                  <code>{key.prefix}…</code>
                </td>
                <td>{API_KEY_SCOPE_LABELS[key.scope] ?? key.scope}</td>
                <td>{formatDateTime(key.created_at)}</td>
                <td>{key.last_used_at ? formatDateTime(key.last_used_at) : 'Never'}</td>
                <td>{revoked ? 'Revoked' : 'Active'}</td>
                <td>
                  {revoked ? null : (
                    <button
                      type="button"
                      className="bc-button bc-button-secondary"
                      onClick={() => onRevoke(key)}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </section>
  );
}

export function ApiKeysPanel() {
  const queryClient = useQueryClient();
  const keysQuery = useQuery({
    queryKey: ['api-keys'],
    queryFn: listApiKeys,
    retry: false,
  });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<ScreenErrorInfo | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['api-keys'] });

  const confirmRevoke = async () => {
    if (!revoking || revokeBusy) return;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      await revokeApiKey(revoking.id);
      setRevoking(null);
      await refresh();
    } catch (cause) {
      setRevokeError(screenError(cause));
    } finally {
      setRevokeBusy(false);
    }
  };

  return (
    <div className="bc-stack">
      <SectionHeader
        title="API keys"
        tipLabel="API keys"
        tip="API keys let outside tools and scripts read or change records in this workspace."
      />
      <div className="bc-card bc-stack">
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="sm" color="secondary">
            Up to 10 active keys. A key's secret is shown once, at creation.
          </Text>
          <button type="button" className="bc-button" onClick={() => setCreating(true)}>
            Create a key
          </button>
        </div>
      </div>

      {keysQuery.isPending ? <LoadingCard label="Loading API keys…" /> : null}
      {keysQuery.isError ? (
        <LoadError
          error={keysQuery.error}
          title="We could not load the API keys."
          onRetry={() => void keysQuery.refetch()}
        />
      ) : null}
      {keysQuery.isSuccess && (keysQuery.data ?? []).length === 0 ? (
        <div className="bc-card">
          <EmptyState
            title="No API keys yet"
            description="Create a key when a tool or script needs access to this workspace."
          />
        </div>
      ) : null}
      {keysQuery.isSuccess && (keysQuery.data ?? []).length > 0 ? (
        <KeyTable keys={keysQuery.data ?? []} onRevoke={setRevoking} />
      ) : null}

      <Dialog
        open={creating || created !== null}
        onClose={() => {
          setCreating(false);
          setCreated(null);
        }}
        title={created ? 'Your new API key' : 'Create an API key'}
        description={
          created
            ? undefined
            : 'The key can read records, or read and change them, depending on the access you pick.'
        }
        size="md"
      >
        {created ? (
          <CreatedKeyPanel
            created={created}
            onDone={() => {
              setCreated(null);
              setCreating(false);
              void refresh();
            }}
          />
        ) : creating ? (
          <CreateKeyForm
            onCreated={(next) => {
              setCreating(false);
              setCreated(next);
              void refresh();
            }}
            onCancel={() => setCreating(false)}
          />
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={revoking !== null}
        onConfirm={() => void confirmRevoke()}
        onCancel={() => {
          setRevoking(null);
          setRevokeError(null);
        }}
        title="Revoke this API key?"
        consequence={`Any tool using "${revoking?.name ?? 'this key'}" will stop working right away. You can create a new key later.`}
        confirmLabel="Revoke key"
        cancelLabel="Keep the key"
        tone="danger"
        busy={revokeBusy}
      />
      {revokeError ? (
        <ErrorPanel
          title="The key was not revoked."
          message={errorMessage(revokeError)}
          details={errorDetails(revokeError)}
          onRetry={() => void confirmRevoke()}
        />
      ) : null}
    </div>
  );
}
