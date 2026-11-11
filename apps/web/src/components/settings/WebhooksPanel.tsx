'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { ConfirmDialog, CopyButton, Dialog, EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  sendWebhookTest,
  updateWebhook,
  type WebhookCreated,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEventType,
} from '../../lib/integrations/api.ts';
import {
  deliveryErrorText,
  deliveryStatusLabel,
  lastDeliveryText,
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENT_ORDER,
  webhookEventsText,
  webhookUrlError,
} from '../../lib/integrations/words.ts';
import { formatDateTime } from '../../lib/settings.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { FieldError, LoadError, LoadingCard, SectionHeader } from './shared.tsx';

const SIGNATURE_HELP =
  'Check each delivery by recomputing the signature: HMAC-SHA256 with your signing secret over "timestamp.body", where timestamp is the BC-Webhook-Timestamp header in seconds. The BC-Webhook-Signature header carries "v1=" plus the hex result. Reject messages whose timestamp is more than 5 minutes old.';

function DeliveryRows({ endpointId, refreshKey }: { endpointId: string; refreshKey: number }) {
  const deliveriesQuery = useQuery({
    queryKey: ['webhook-deliveries', endpointId, refreshKey],
    queryFn: () => listWebhookDeliveries(endpointId, 10),
    retry: false,
  });

  if (deliveriesQuery.isPending) {
    return (
      <Text size="sm" color="secondary">
        Loading deliveries…
      </Text>
    );
  }
  if (deliveriesQuery.isError) {
    return (
      <Text size="sm" color="secondary">
        We could not load the deliveries.{' '}
        <button type="button" className="bc-button bc-button-secondary" onClick={() => void deliveriesQuery.refetch()}>
          Try again
        </button>
      </Text>
    );
  }
  const deliveries = deliveriesQuery.data ?? [];
  if (deliveries.length === 0) {
    return (
      <Text size="sm" color="secondary">
        No deliveries yet.
      </Text>
    );
  }
  return (
    <div className="bc-table-scroll">
    <table className="bc-data-table">
      <caption className="bc-muted">Recent deliveries for this address, newest first.</caption>
      <thead>
        <tr>
          <th scope="col">Event</th>
          <th scope="col">Status</th>
          <th scope="col">Tries</th>
          <th scope="col">HTTP status</th>
          <th scope="col">Problem</th>
          <th scope="col">Sent</th>
        </tr>
      </thead>
      <tbody>
        {deliveries.map((delivery: WebhookDelivery) => (
          <tr key={delivery.id}>
            <td>{delivery.event_type === 'webhook.test' ? 'Test message' : delivery.event_type}</td>
            <td>{deliveryStatusLabel(delivery.status)}</td>
            <td>{delivery.attempts}</td>
            <td>{delivery.last_http_status ?? '—'}</td>
            <td>{deliveryErrorText(delivery.last_error) || '—'}</td>
            <td>{formatDateTime(delivery.created_at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function AddWebhookForm({
  onCreated,
  onCancel,
}: {
  onCreated: (created: WebhookCreated) => void;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<Set<WebhookEventType>>(new Set(['object.created', 'object.updated']));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const urlProblem = url.trim() === '' ? null : webhookUrlError(url);
  const noEvents = events.size === 0;

  const toggleEvent = (event: WebhookEventType) => {
    setEvents((current) => {
      const next = new Set(current);
      if (next.has(event)) next.delete(event);
      else next.add(event);
      return next;
    });
  };

  const submit = async () => {
    if (pending) return;
    const problem = webhookUrlError(url);
    if (problem) {
      setError({ code: 'VALIDATION_ERROR', message: problem });
      return;
    }
    if (events.size === 0) {
      setError({ code: 'VALIDATION_ERROR', message: 'Pick at least one event to send.' });
      return;
    }
    setPending(true);
    setError(null);
    try {
      onCreated(
        await createWebhook({
          url: url.trim(),
          event_types: WEBHOOK_EVENT_ORDER.filter((event) => events.has(event)),
        }),
      );
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="bc-stack"
      aria-label="Add a webhook"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Address that receives events</Text>
        </span>
        <input
          className="bc-input"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="https://example.com/hooks/business-core"
          inputMode="url"
          data-autofocus
        />
        <FieldError id="webhook-url-error" message={urlProblem} />
      </label>
      <fieldset className="bc-stack" style={{ border: 'none', margin: 0, padding: 0 }}>
        <legend className="bc-muted">
          <Text size="sm">Send me events for</Text>
        </legend>
        {WEBHOOK_EVENT_ORDER.map((event) => (
          <label key={event} className="bc-row">
            <input
              type="checkbox"
              checked={events.has(event)}
              onChange={() => toggleEvent(event)}
            />
            <span>
              <Text size="sm">{WEBHOOK_EVENT_LABELS[event]}</Text>
            </span>
          </label>
        ))}
        <FieldError id="webhook-events-error" message={noEvents ? 'Pick at least one event to send.' : null} />
      </fieldset>
      {error ? (
        <ErrorPanel
          title="The webhook was not added."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      <div className="bc-row">
        <button type="submit" className="bc-button" disabled={pending}>
          {pending ? 'Adding…' : 'Add webhook'}
        </button>
        <button type="button" className="bc-button bc-button-secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function CreatedWebhookPanel({ created, onDone }: { created: WebhookCreated; onDone: () => void }) {
  return (
    <div className="bc-stack">
      <Text size="sm">Copy this signing secret now. You will not see it again.</Text>
      <div className="bc-row">
        <code className="bc-input" style={{ flex: 1, overflowWrap: 'anywhere' }}>
          {created.signing_secret}
        </code>
        <CopyButton value={created.signing_secret} label="Copy signing secret" display="text" />
      </div>
      <Text size="sm" color="secondary">
        {SIGNATURE_HELP}
      </Text>
      <div className="bc-row">
        <button type="button" className="bc-button" onClick={onDone} data-autofocus>
          Done
        </button>
      </div>
    </div>
  );
}

function EndpointCard({
  endpoint,
  onToggle,
  onTest,
  onDelete,
  busy,
}: {
  endpoint: WebhookEndpoint;
  onToggle: (endpoint: WebhookEndpoint) => void;
  onTest: (endpoint: WebhookEndpoint) => void;
  onDelete: (endpoint: WebhookEndpoint) => void;
  busy: boolean;
}) {
  const [showDeliveries, setShowDeliveries] = useState(false);
  const [testTick, setTestTick] = useState(0);
  return (
    <section className="bc-card bc-stack" aria-label={`Webhook ${endpoint.url}`}>
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <code style={{ overflowWrap: 'anywhere' }}>{endpoint.url}</code>
        <Text size="sm" color={endpoint.active ? 'primary' : 'secondary'} weight="medium">
          {endpoint.active ? 'On' : 'Off'}
        </Text>
      </div>
      <Text size="sm" color="secondary">
        Sends: {webhookEventsText(endpoint)}
      </Text>
      <Text size="sm" color="secondary">
        {lastDeliveryText(endpoint)}
      </Text>
      <div className="bc-row">
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={busy}
          onClick={() => onToggle(endpoint)}
        >
          {endpoint.active ? 'Turn off' : 'Turn on'}
        </button>
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={busy || !endpoint.active}
          onClick={() => {
            onTest(endpoint);
            setTestTick((tick) => tick + 1);
          }}
        >
          Send test
        </button>
        <button
          type="button"
          className="bc-button bc-button-secondary"
          aria-expanded={showDeliveries}
          onClick={() => setShowDeliveries((open) => !open)}
        >
          {showDeliveries ? 'Hide deliveries' : 'Recent deliveries'}
        </button>
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={busy}
          onClick={() => onDelete(endpoint)}
        >
          Delete
        </button>
      </div>
      {showDeliveries ? <DeliveryRows endpointId={endpoint.id} refreshKey={testTick} /> : null}
    </section>
  );
}

export function WebhooksPanel() {
  const queryClient = useQueryClient();
  const webhooksQuery = useQuery({
    queryKey: ['webhooks'],
    queryFn: listWebhooks,
    retry: false,
  });
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<WebhookCreated | null>(null);
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ScreenErrorInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['webhooks'] });

  const toggle = async (endpoint: WebhookEndpoint) => {
    if (busyId) return;
    setBusyId(endpoint.id);
    setActionError(null);
    try {
      await updateWebhook(endpoint.id, { active: !endpoint.active });
      await refresh();
    } catch (cause) {
      setActionError(screenError(cause));
    } finally {
      setBusyId(null);
    }
  };

  const sendTest = async (endpoint: WebhookEndpoint) => {
    if (busyId) return;
    setBusyId(endpoint.id);
    setActionError(null);
    setNotice(null);
    try {
      await sendWebhookTest(endpoint.id);
      setNotice(`Test message queued for ${endpoint.url}. Open Recent deliveries to watch it arrive.`);
      await queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', endpoint.id] });
    } catch (cause) {
      setActionError(screenError(cause));
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleting || busyId) return;
    setBusyId(deleting.id);
    setActionError(null);
    try {
      await deleteWebhook(deleting.id);
      setDeleting(null);
      await refresh();
    } catch (cause) {
      setActionError(screenError(cause));
    } finally {
      setBusyId(null);
    }
  };

  const endpoints = webhooksQuery.data ?? [];

  return (
    <div className="bc-stack">
      <SectionHeader
        title="Webhooks"
        tipLabel="webhooks"
        tip="Webhooks tell another tool when records change, so your other systems stay in step."
      />
      <div className="bc-card bc-stack">
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="sm" color="secondary">
            Up to 5 addresses. Each one gets a signing secret at creation.
          </Text>
          <button type="button" className="bc-button" onClick={() => setAdding(true)}>
            Add a webhook
          </button>
        </div>
        <Text size="sm" color="secondary">
          {SIGNATURE_HELP}
        </Text>
      </div>

      {notice ? (
        <div className="bc-alert bc-alert-info" role="status">
          <Text size="sm">{notice}</Text>
        </div>
      ) : null}
      {actionError ? (
        <ErrorPanel title="That did not work." message={errorMessage(actionError)} details={errorDetails(actionError)} />
      ) : null}

      {webhooksQuery.isPending ? <LoadingCard label="Loading webhooks…" /> : null}
      {webhooksQuery.isError ? (
        <LoadError
          error={webhooksQuery.error}
          title="We could not load the webhooks."
          onRetry={() => void webhooksQuery.refetch()}
        />
      ) : null}
      {webhooksQuery.isSuccess && endpoints.length === 0 ? (
        <div className="bc-card">
          <EmptyState
            title="No webhooks yet"
            description="Add an address and pick the events it should hear about."
          />
        </div>
      ) : null}
      {endpoints.map((endpoint) => (
        <EndpointCard
          key={endpoint.id}
          endpoint={endpoint}
          busy={busyId === endpoint.id}
          onToggle={(item) => void toggle(item)}
          onTest={(item) => void sendTest(item)}
          onDelete={setDeleting}
        />
      ))}

      <Dialog
        open={adding || created !== null}
        onClose={() => {
          setAdding(false);
          setCreated(null);
        }}
        title={created ? 'Your new webhook' : 'Add a webhook'}
        description={created ? undefined : 'Pick the events this address should hear about.'}
        size="md"
      >
        {created ? (
          <CreatedWebhookPanel
            created={created}
            onDone={() => {
              setCreated(null);
              setAdding(false);
              void refresh();
            }}
          />
        ) : adding ? (
          <AddWebhookForm
            onCreated={(next) => {
              setAdding(false);
              setCreated(next);
              void refresh();
            }}
            onCancel={() => setAdding(false)}
          />
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleting(null)}
        title="Delete this webhook?"
        consequence={`Events will stop going to ${deleting?.url ?? 'this address'} and its delivery history is removed.`}
        confirmLabel="Delete webhook"
        cancelLabel="Keep it"
        tone="danger"
        busy={busyId !== null}
      />
    </div>
  );
}
