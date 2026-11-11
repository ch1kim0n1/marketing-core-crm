// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MapStep } from '../src/components/MapStep.tsx';
import { SettingsScreen } from '../src/components/SettingsScreen.tsx';
import { ApiKeysPanel } from '../src/components/settings/ApiKeysPanel.tsx';
import { CustomFieldsPanel } from '../src/components/settings/CustomFieldsPanel.tsx';
import { ModelKeyPanel } from '../src/components/settings/ModelKeyPanel.tsx';
import { WebhooksPanel } from '../src/components/settings/WebhooksPanel.tsx';
import {
  createApiKey,
  createCustomField,
  createWebhook,
  setModelKey,
} from '../src/lib/integrations/api.ts';
import type { ProfileResponse } from '../src/lib/wizard.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function error500() {
  return HttpResponse.json(
    { error: { code: 'INTERNAL', message: 'Server is down.', request_id: 'r1' } },
    { status: 500 },
  );
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
});
afterEach(() => server.resetHandlers());

describe('CustomFieldsPanel', () => {
  it('shows loading, empty, error and filled states', async () => {
    const view = renderWithClient(<CustomFieldsPanel />);
    expect(screen.getByText('Loading custom fields…')).toBeInTheDocument();
    view.unmount();

    const emptyView = renderWithClient(<CustomFieldsPanel />);
    expect(await screen.findByText('No custom fields yet')).toBeInTheDocument();
    emptyView.unmount();

    server.use(http.get(/\/v1\/custom-fields$/, () => error500()));
    const errorView = renderWithClient(<CustomFieldsPanel />);
    expect(await screen.findByText('We could not load the custom fields.')).toBeInTheDocument();
    expect(screen.getByText('Server is down.')).toBeInTheDocument();
    errorView.unmount();
    server.resetHandlers();

    await createCustomField({ type: 'contact', key: 'plan_tier', label: 'Plan tier', kind: 'text' });
    renderWithClient(<CustomFieldsPanel />);
    expect(await screen.findByText('Plan tier')).toBeInTheDocument();
    expect(screen.getByText('cf_plan_tier')).toBeInTheDocument();
    expect(screen.getByText(/Archiving hides a field from record forms/)).toBeInTheDocument();
  });

  it('adds a choice-list field and validates the key and options', async () => {
    renderWithClient(<CustomFieldsPanel />);
    await screen.findByText('No custom fields yet');

    fireEvent.click(screen.getByRole('button', { name: 'Add a field' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText('Field name'), { target: { value: 'Renewal Date' } });
    expect(within(dialog).getByLabelText(/Field key/)).toHaveValue('renewal_date');

    fireEvent.change(within(dialog).getByLabelText(/Field key/), { target: { value: 'Bad Key' } });
    expect(await within(dialog).findByText(/lowercase letters, numbers and underscores/)).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Field kind/), { target: { value: 'select' } });
    fireEvent.change(within(dialog).getByLabelText(/Field key/), { target: { value: 'renewal_date' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));
    expect(
      (await within(dialog).findAllByText('A choice list needs at least one option.')).length,
    ).toBeGreaterThan(0);

    fireEvent.change(within(dialog).getByLabelText(/Options, one per line/), {
      target: { value: 'Hot\nWarm\nCold' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Renewal Date')).toBeInTheDocument();
    expect(screen.getByText('cf_renewal_date')).toBeInTheDocument();
    expect(screen.getByText('Hot, Warm, Cold')).toBeInTheDocument();
  });
});

describe('ApiKeysPanel', () => {
  it('shows loading, empty, error and filled states', async () => {
    const view = renderWithClient(<ApiKeysPanel />);
    expect(screen.getByText('Loading API keys…')).toBeInTheDocument();
    view.unmount();

    const emptyView = renderWithClient(<ApiKeysPanel />);
    expect(await screen.findByText('No API keys yet')).toBeInTheDocument();
    emptyView.unmount();

    server.use(http.get(/\/v1\/api-keys$/, () => error500()));
    const errorView = renderWithClient(<ApiKeysPanel />);
    expect(await screen.findByText('We could not load the API keys.')).toBeInTheDocument();
    expect(screen.getByText('Server is down.')).toBeInTheDocument();
    errorView.unmount();
    server.resetHandlers();

    await createApiKey({ name: 'Reports bot', scope: 'write' });
    renderWithClient(<ApiKeysPanel />);
    expect(await screen.findByText('Reports bot')).toBeInTheDocument();
    expect(screen.getByText('Read and write')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('shows the secret once with a curl example, then forgets it', async () => {
    renderWithClient(<ApiKeysPanel />);
    await screen.findByText('No API keys yet');

    fireEvent.click(screen.getByRole('button', { name: 'Create a key' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Key name'), { target: { value: 'Sync job' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /Read and write/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));

    expect(
      await screen.findByText('Copy this key now. You will not see it again.'),
    ).toBeInTheDocument();
    const secret = await screen.findByText(/^bck_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
    const secretText = secret.textContent ?? '';
    const curl = screen.getByText(/Authorization: Bearer/);
    expect(curl.textContent).toContain(secretText.slice(0, 20));
    expect(curl.textContent).not.toContain(secretText);
    expect(curl.textContent).toContain('…');

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText(secretText)).not.toBeInTheDocument());
    expect(await screen.findByText('Sync job')).toBeInTheDocument();
  });

  it('revokes a key through the confirmation dialog', async () => {
    await createApiKey({ name: 'Old key', scope: 'read' });
    renderWithClient(<ApiKeysPanel />);
    await screen.findByText('Old key');

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText(/Any tool using "Old key" will stop working/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke key' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument());
    expect(await screen.findByText('Revoked')).toBeInTheDocument();
  });
});

describe('WebhooksPanel', () => {
  it('shows loading, empty, error and filled states', async () => {
    const view = renderWithClient(<WebhooksPanel />);
    expect(screen.getByText('Loading webhooks…')).toBeInTheDocument();
    view.unmount();

    const emptyView = renderWithClient(<WebhooksPanel />);
    expect(await screen.findByText('No webhooks yet')).toBeInTheDocument();
    emptyView.unmount();

    server.use(http.get(/\/v1\/webhooks$/, () => error500()));
    const errorView = renderWithClient(<WebhooksPanel />);
    expect(await screen.findByText('We could not load the webhooks.')).toBeInTheDocument();
    expect(screen.getByText('Server is down.')).toBeInTheDocument();
    errorView.unmount();
    server.resetHandlers();

    await createWebhook({
      url: 'https://example.com/hook',
      event_types: ['object.created'],
    });
    renderWithClient(<WebhooksPanel />);
    expect(await screen.findByText('https://example.com/hook')).toBeInTheDocument();
    expect(screen.getByText('On')).toBeInTheDocument();
    expect(screen.getByText(/A record is created/)).toBeInTheDocument();
    expect(screen.getByText('No deliveries yet')).toBeInTheDocument();
  });

  it('adds a webhook, shows the signing secret once and explains signatures', async () => {
    renderWithClient(<WebhooksPanel />);
    await screen.findByText('No webhooks yet');

    fireEvent.click(screen.getByRole('button', { name: 'Add a webhook' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/Address that receives events/), {
      target: { value: 'http://example.com/hook' },
    });
    expect(await within(dialog).findByText(/Use an https:\/\/ address/)).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Address that receives events/), {
      target: { value: 'https://example.com/hook' },
    });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /A record is changed/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add webhook' }));

    expect(await screen.findByText('Copy this signing secret now. You will not see it again.')).toBeInTheDocument();
    const secret = await screen.findByText(/^whsec_[A-Za-z0-9_-]{43}$/);
    const secretText = secret.textContent ?? '';
    const secretDialog = screen.getByRole('dialog');
    expect(within(secretDialog).getByText(/HMAC-SHA256/)).toBeInTheDocument();
    expect(within(secretDialog).getByText(/BC-Webhook-Timestamp/)).toBeInTheDocument();
    expect(within(secretDialog).getByText(/BC-Webhook-Signature/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText(secretText)).not.toBeInTheDocument());
    expect(await screen.findByText('https://example.com/hook')).toBeInTheDocument();
  });

  it('toggles, sends a test that turns delivered, and deletes with confirmation', async () => {
    await createWebhook({ url: 'https://example.com/hook', event_types: ['object.created'] });
    renderWithClient(<WebhooksPanel />);
    await screen.findByText('https://example.com/hook');

    fireEvent.click(screen.getByRole('button', { name: 'Recent deliveries' }));
    expect(await screen.findByText('No deliveries yet.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Send test' }));
    expect(await screen.findByText(/Test message queued/)).toBeInTheDocument();
    expect(await screen.findByText('Waiting to send')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Hide deliveries' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recent deliveries' }));
    expect(await screen.findByText('Delivered')).toBeInTheDocument();
    expect(screen.getByText('200')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(screen.getByText('Off')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText(/delivery history is removed/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete webhook' }));

    await waitFor(() => expect(screen.queryByText('https://example.com/hook')).not.toBeInTheDocument());
    expect(await screen.findByText('No webhooks yet')).toBeInTheDocument();
  });
});

describe('ModelKeyPanel', () => {
  it('shows loading, error and all three status sentences', async () => {
    const view = renderWithClient(<ModelKeyPanel />);
    expect(screen.getByText('Checking the AI key…')).toBeInTheDocument();
    view.unmount();

    const noneView = renderWithClient(<ModelKeyPanel />);
    expect(await screen.findByText('No AI key set')).toBeInTheDocument();
    noneView.unmount();

    server.use(
      http.get(/\/v1\/workspace\/model-key$/, () => error500()),
    );
    const errorView = renderWithClient(<ModelKeyPanel />);
    expect(await screen.findByText('We could not check the AI key.')).toBeInTheDocument();
    errorView.unmount();
    server.resetHandlers();

    server.use(
      http.get(/\/v1\/workspace\/model-key$/, () =>
        HttpResponse.json({
          data: { source: 'server', provider: 'openai', model: 'gpt-4.1-mini', last4: null, updated_at: null },
          meta: { request_id: 'r1' },
        }),
      ),
    );
    const serverView = renderWithClient(<ModelKeyPanel />);
    expect(await screen.findByText('Using the Business Core key')).toBeInTheDocument();
    serverView.unmount();
    server.resetHandlers();

    await setModelKey({ provider: 'openai', api_key: 'sk-workspace-key-1234abcd', accept_terms: true });
    renderWithClient(<ModelKeyPanel />);
    expect(await screen.findByText('Using your key ending in abcd')).toBeInTheDocument();
    expect(screen.getByText(/Record text from your questions is sent to the AI provider/)).toBeInTheDocument();
  });

  it('sets and removes a key through the dialogs', async () => {
    renderWithClient(<ModelKeyPanel />);
    await screen.findByText('No AI key set');

    fireEvent.click(screen.getByRole('button', { name: 'Set a key' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^API key$/), {
      target: { value: 'sk-test-key-that-is-long-enough' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Model \(optional\)/), { target: { value: 'gpt-4.1' } });
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save key' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Using your key ending in ough')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    const confirm = await screen.findByRole('dialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove key' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('No AI key set')).toBeInTheDocument();
  });
});

describe('SettingsScreen integrations tabs', () => {
  it('lists all eight sections and opens the new ones', async () => {
    renderWithClient(<SettingsScreen />);
    for (const name of [
      'Export',
      'Members',
      'Workspace',
      'AI',
      'Activity log',
      'Custom fields',
      'API keys',
      'Webhooks',
    ]) {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole('tab', { name: 'Custom fields' }));
    const fieldsPanel = document.getElementById('settings-panel-custom-fields');
    expect(fieldsPanel).not.toBeNull();
    await within(fieldsPanel as HTMLElement).findByText('Custom fields');

    fireEvent.click(screen.getByRole('tab', { name: 'AI' }));
    await within(document.getElementById('settings-panel-ai') as HTMLElement).findByText('No AI key set');
  });
});

describe('MapStep detected source note', () => {
  const baseTable = {
    key: 'contacts',
    row_count: 2,
    columns: [
      { name: 'Email', inferred_type: 'email', null_ratio: 0, unique_ratio: 1, evidence: ['All values look like emails.'] },
    ],
    key_candidates: ['Email'],
    relation_candidates: [],
  };

  function profileWith(detected: { system: 'hubspot' | 'pipedrive'; object: 'contacts' | 'companies' | 'deals' | 'persons' | 'organizations'; confidence: number } | null): ProfileResponse {
    return {
      artifact_sha256: 'a'.repeat(64),
      parser_version: 'mock-parser-0.1',
      tables: [
        {
          ...baseTable,
          ...(detected ? { detected_source: detected } : {}),
        },
      ],
      warnings: [],
      suggested_mappings: [],
    } as ProfileResponse;
  }

  it('shows the plain-words note when the profile detected a source', async () => {
    renderWithClient(
      <MapStep
        importId="import-1"
        profile={profileWith({ system: 'hubspot', object: 'contacts', confidence: 1 })}
        jobRevision={1}
        artifactId="artifact-1"
      />,
    );
    expect(
      await screen.findByText(
        'This looks like a HubSpot contacts export. We filled in the usual columns for you; check them before you continue.',
      ),
    ).toBeInTheDocument();
  });

  it('shows nothing for a pipedrive people file uses people wording', async () => {
    renderWithClient(
      <MapStep
        importId="import-2"
        profile={profileWith({ system: 'pipedrive', object: 'persons', confidence: 0.8 })}
        jobRevision={1}
        artifactId="artifact-1"
      />,
    );
    expect(
      await screen.findByText(/This looks like a Pipedrive people export/),
    ).toBeInTheDocument();
  });

  it('shows no note when there is no detected source', async () => {
    renderWithClient(
      <MapStep
        importId="import-3"
        profile={profileWith(null)}
        jobRevision={1}
        artifactId="artifact-1"
      />,
    );
    await screen.findByText('Source column');
    expect(screen.queryByText(/This looks like a/)).not.toBeInTheDocument();
  });
});
