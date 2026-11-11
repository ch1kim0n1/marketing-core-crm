// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/auth/navigation.ts', () => ({ goTo: vi.fn() }));
import { goTo } from '../src/lib/auth/navigation.ts';

import { ConnectCallback } from '../src/components/connect/ConnectCallback.tsx';
import { ConnectionsPanel } from '../src/components/settings/ConnectionsPanel.tsx';
import {
  CONNECT_CALLBACK_KEY,
  captureConnectCallback,
  formatMetricValue,
  metricCountsText,
  providerStateLabel,
  readinessActionHref,
  readinessLevelLabel,
  recommendationLabel,
  runStateLabel,
  type ConnectorProviderInfo,
  type ReadinessMetric,
} from '../src/lib/connectors.ts';
import { MOCK_CURRENT_PRINCIPAL_ID } from '../src/lib/record/types.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.mocked(goTo).mockClear();
});
afterEach(() => server.resetHandlers());

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConnectionsPanel />
    </QueryClientProvider>,
  );
}

function renderCallback() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ConnectCallback />
    </QueryClientProvider>,
  );
}

function providerInfo(partial: Partial<ConnectorProviderInfo>): ConnectorProviderInfo {
  return {
    provider: 'hubspot',
    name: 'HubSpot',
    configured: true,
    account: null,
    ...partial,
  };
}

function metric(partial: Partial<ReadinessMetric>): ReadinessMetric {
  return {
    key: 'k',
    label: 'Label',
    value: null,
    unit: 'percent',
    level: null,
    target: 'target',
    count: null,
    total: null,
    examples: [],
    action: null,
    ...partial,
  };
}

// Drives the real mock authorize + callback endpoints so the component tests
// run against the same state machine the app uses.
async function connectViaApi(provider: 'hubspot' | 'pipedrive'): Promise<void> {
  const auth = await fetch(`${BASE}/v1/connectors/${provider}/authorize`, {
    method: 'POST',
    headers: WORKSPACE,
  });
  expect(auth.status).toBe(200);
  const body = (await auth.json()) as { data: { authorize_url: string } };
  const state = new URL(body.data.authorize_url).searchParams.get('state');
  expect(state).toBeTruthy();
  const callback = await fetch(`${BASE}/v1/connectors/callback`, {
    method: 'POST',
    headers: { ...WORKSPACE, 'content-type': 'application/json' },
    body: JSON.stringify({ state, code: 'mock-code' }),
  });
  expect(callback.status).toBe(200);
}

// ------------------------------------------------------------------ labels

describe('connector wording', () => {
  it('names every provider state in plain words', () => {
    expect(providerStateLabel(providerInfo({}))).toBe('Not connected');
    expect(providerStateLabel(providerInfo({ configured: false }))).toBe('Not set up on this server');
    expect(
      providerStateLabel(
        providerInfo({
          account: {
            provider: 'hubspot',
            status: 'connected',
            display_name: 'Example',
            scopes: [],
            connected_by: MOCK_CURRENT_PRINCIPAL_ID,
            connected_at: '2026-11-10T00:00:00.000Z',
            last_sync_at: null,
            last_sync_status: null,
            last_error: null,
          },
        }),
      ),
    ).toBe('Connected');
    expect(
      providerStateLabel(
        providerInfo({
          account: {
            provider: 'hubspot',
            status: 'error',
            display_name: null,
            scopes: [],
            connected_by: MOCK_CURRENT_PRINCIPAL_ID,
            connected_at: '2026-11-10T00:00:00.000Z',
            last_sync_at: null,
            last_sync_status: null,
            last_error: 'token expired',
          },
        }),
      ),
    ).toBe('Needs attention');
    expect(
      providerStateLabel(
        providerInfo({
          account: {
            provider: 'hubspot',
            status: 'disconnected',
            display_name: null,
            scopes: [],
            connected_by: MOCK_CURRENT_PRINCIPAL_ID,
            connected_at: '2026-11-10T00:00:00.000Z',
            last_sync_at: null,
            last_sync_status: null,
            last_error: null,
          },
        }),
      ),
    ).toBe('Not connected');
  });

  it('names every sync run state', () => {
    expect(runStateLabel('QUEUED')).toBe('Waiting');
    expect(runStateLabel('RUNNING')).toBe('Running');
    expect(runStateLabel('DONE')).toBe('Done');
    expect(runStateLabel('FAILED')).toBe('Failed');
  });
});

describe('readiness wording', () => {
  it('maps levels and recommendations to plain words', () => {
    expect(readinessLevelLabel(1)).toBe('Needs repair');
    expect(readinessLevelLabel(3)).toBe('Usable');
    expect(readinessLevelLabel(5)).toBe('Ready');
    expect(readinessLevelLabel(null)).toBe('No data');
    expect(recommendationLabel('fix_now')).toBe('Fix now');
    expect(recommendationLabel('next')).toBe('Next');
    expect(recommendationLabel('leave')).toBe('Leave');
    expect(recommendationLabel('no_data')).toBe('No data');
  });

  it('formats metric values without inventing numbers', () => {
    expect(formatMetricValue(metric({ value: 68.3 }))).toBe('68.3%');
    expect(formatMetricValue(metric({ value: 3, unit: 'count' }))).toBe('3');
    expect(formatMetricValue(metric({ value: null }))).toBe('No data');
    expect(metricCountsText(metric({ count: 82, total: 120 }))).toBe('82 of 120');
    expect(metricCountsText(metric({ count: null, total: 120 }))).toBeNull();
  });

  it('builds action links to the filtered record list', () => {
    const href = readinessActionHref({
      kind: 'open_records',
      type_key: 'contact',
      label: 'Show contacts without an email',
      filter_ast: { op: 'and', clauses: [{ field: 'email', cmp: 'is_null' }] } as never,
    });
    expect(href.startsWith('/workspace?')).toBe(true);
    expect(href).toContain('type=contact');
    expect(href).toContain('filter=');
    const plain = readinessActionHref({ kind: 'open_records', type_key: 'deal', label: 'Deals' });
    expect(plain).toBe('/workspace?type=deal');
  });
});

// ------------------------------------------------------- callback capture

describe('captureConnectCallback', () => {
  it('moves code and state into sessionStorage and strips them from the URL', () => {
    window.history.replaceState(null, '', '/connect/callback?code=abc&state=xyz&utm_source=provider');
    const params = captureConnectCallback();
    expect(params).toEqual({ code: 'abc', state: 'xyz', error: null });
    expect(window.location.search).toBe('?utm_source=provider');
    expect(window.sessionStorage.getItem(CONNECT_CALLBACK_KEY)).toContain('abc');
  });

  it('keeps an error parameter and removes it from the URL too', () => {
    window.history.replaceState(null, '', '/connect/callback?error=access_denied');
    const params = captureConnectCallback();
    expect(params?.error).toBe('access_denied');
    expect(window.location.search).toBe('');
  });
});

// ------------------------------------------------------- ConnectionsPanel

describe('ConnectionsPanel', () => {
  it('lists both providers as not connected', async () => {
    renderPanel();
    expect(await screen.findByText('HubSpot')).toBeInTheDocument();
    expect(screen.getByText('Pipedrive')).toBeInTheDocument();
    expect(screen.getAllByText('Not connected')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Connect HubSpot' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Connect Pipedrive' })).toBeEnabled();
  });

  it('marks a provider the server has not set up', async () => {
    server.use(
      http.get(/\/v1\/connectors$/, () =>
        HttpResponse.json({
          data: [
            {
              provider: 'hubspot',
              name: 'HubSpot',
              configured: false,
              account: null,
            },
            {
              provider: 'pipedrive',
              name: 'Pipedrive',
              configured: true,
              account: null,
            },
          ],
          meta: { request_id: 'req-1' },
        }),
      ),
    );
    renderPanel();
    expect(await screen.findByText('Not set up on this server')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect HubSpot' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Connect Pipedrive' })).toBeEnabled();
  });

  it('sends the browser to the provider consent page on Connect', async () => {
    renderPanel();
    const connect = await screen.findByRole('button', { name: 'Connect HubSpot' });
    fireEvent.click(connect);
    await waitFor(() => expect(goTo).toHaveBeenCalledTimes(1));
    const target = vi.mocked(goTo).mock.calls[0]?.[0] ?? '';
    expect(target).toContain('/connect/callback?');
    expect(target).toContain('code=mock-code');
    expect(target).toContain('state=');
  });

  it('shows the connected state with Sync now and Disconnect', async () => {
    await connectViaApi('hubspot');
    renderPanel();
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(screen.getByText(/Signed in as/)).toBeInTheDocument();
  });

  it('polls a sync from queued to done and links the imports', async () => {
    await connectViaApi('hubspot');
    renderPanel();
    const sync = await screen.findByRole('button', { name: 'Sync now' });
    fireEvent.click(sync);
    // The first runs fetch advances the mock run to RUNNING, the next poll
    // finishes it. SYNC_POLL_MS is 3 s, so allow for two polls.
    expect(await screen.findByText('Running', {}, { timeout: 8000 })).toBeInTheDocument();
    const done = await screen.findByText('Done', {}, { timeout: 10000 });
    expect(done).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: 'Open import' });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute('href')).toMatch(/^\/imports\/[0-9a-f-]{36}$/);
    }
    expect(screen.getByText(/Contacts: 2 rows/)).toBeInTheDocument();
  }, 20000);

  it('asks before disconnecting and keeps imports note visible', async () => {
    await connectViaApi('pipedrive');
    renderPanel();
    const disconnect = await screen.findByRole('button', { name: 'Disconnect' });
    fireEvent.click(disconnect);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Imports already made stay/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect Pipedrive' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect((await screen.findAllByText('Not connected')).length).toBe(2);
    expect(screen.getByRole('button', { name: 'Connect Pipedrive' })).toBeEnabled();
  });

  it('keeps connect controls disabled for a member without admin rights', async () => {
    server.use(
      http.get(/\/v1\/workspace\/members$/, () =>
        HttpResponse.json({
          data: [
            {
              principal_id: MOCK_CURRENT_PRINCIPAL_ID,
              role: 'viewer',
              role_id: 'role-viewer',
              email: null,
              capabilities: ['object:read'],
              created_at: '2025-08-14T09:00:00.000Z',
            },
          ],
          meta: { request_id: 'req-1' },
        }),
      ),
    );
    renderPanel();
    const connect = await screen.findByRole('button', { name: 'Connect HubSpot' });
    await waitFor(() => expect(connect).toBeDisabled());
    expect(
      screen.getAllByText('Only workspace admins can connect or disconnect providers.').length,
    ).toBe(2);
  });
});

// --------------------------------------------------------- ConnectCallback

describe('ConnectCallback', () => {
  it('finishes the connection and cleans the URL', async () => {
    const auth = await fetch(`${BASE}/v1/connectors/hubspot/authorize`, {
      method: 'POST',
      headers: WORKSPACE,
    });
    const { data } = (await auth.json()) as { data: { authorize_url: string } };
    const url = new URL(data.authorize_url);
    window.history.replaceState(
      null,
      '',
      `/connect/callback?code=${url.searchParams.get('code')}&state=${url.searchParams.get('state')}`,
    );
    renderCallback();
    expect(await screen.findByText('HubSpot is connected.')).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(window.sessionStorage.getItem(CONNECT_CALLBACK_KEY)).toBeNull();
    expect(screen.getByRole('link', { name: 'Open Settings, Connections' })).toHaveAttribute(
      'href',
      '/settings?tab=connections',
    );
  });

  it('reports a provider decline from the error parameter', async () => {
    window.history.replaceState(null, '', '/connect/callback?error=access_denied');
    renderCallback();
    expect(
      await screen.findByText('The provider did not accept the connection. Try Connect again.'),
    ).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(window.sessionStorage.getItem(CONNECT_CALLBACK_KEY)).toBeNull();
  });

  it('reports an expired or reused link', async () => {
    window.history.replaceState(null, '', '/connect/callback?code=mock-code&state=not-a-real-state');
    renderCallback();
    expect(
      await screen.findByText('This connection link is not valid or has expired.'),
    ).toBeInTheDocument();
    expect(window.sessionStorage.getItem(CONNECT_CALLBACK_KEY)).toBeNull();
  });

  it('reports a missing callback pair', async () => {
    window.history.replaceState(null, '', '/connect/callback');
    renderCallback();
    expect(
      await screen.findByText('This connection link is not valid or has expired.'),
    ).toBeInTheDocument();
  });
});
