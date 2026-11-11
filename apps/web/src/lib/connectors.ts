import type { components } from '@bc/contracts';

import { goTo } from './auth/navigation.ts';
import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import { isFilterAst, recordTypeLabel } from './crm.ts';
import { apiError } from './screens/errors.ts';

// Client helpers for the M11c connector and readiness surface (contract v15).
// Connectors pull provider data into normal imports; the readiness report is
// computed by fixed rules and never calls a model.

export type Schema = components['schemas'];
export type ConnectorProvider = 'hubspot' | 'pipedrive';
export type ConnectorProviderInfo = Schema['ConnectorProviderInfo'];
export type ConnectorAccount = Schema['ConnectorAccount'];
export type ConnectorSyncRun = Schema['ConnectorSyncRun'];
export type ConnectorSyncState = ConnectorSyncRun['state'];
export type ConnectorDisconnected = Schema['ConnectorDisconnected'];
export type ReadinessReport = Schema['ReadinessReport'];
export type ReadinessArea = Schema['ReadinessArea'];
export type ReadinessMetric = Schema['ReadinessMetric'];
export type ReadinessRecommendation = ReadinessArea['recommendation'];
export type ReadinessSnapshot = Schema['ReadinessSnapshot'];
export type ReadinessAction = NonNullable<ReadinessMetric['action']>;

export const CONNECTOR_PROVIDERS: readonly ConnectorProvider[] = ['hubspot', 'pipedrive'];
export const SYNC_POLL_MS = 3000;
export const RUNS_PAGE_SIZE = 10;

// ------------------------------------------------------------------ fetch

export async function listConnectorProviders(): Promise<ConnectorProviderInfo[]> {
  const api = createApi();
  const result = await api.GET('/v1/connectors', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function startConnectorAuthorize(
  provider: ConnectorProvider,
): Promise<{ authorize_url: string }> {
  const api = createApi();
  const result = await api.POST('/v1/connectors/{provider}/authorize', {
    params: { path: { provider }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function completeConnectorCallback(input: {
  state: string;
  code: string;
}): Promise<ConnectorAccount> {
  const api = createApi();
  const result = await api.POST('/v1/connectors/callback', {
    params: { header: await sessionHeaders() },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function disconnectConnector(
  provider: ConnectorProvider,
): Promise<ConnectorDisconnected> {
  const api = createApi();
  const result = await api.DELETE('/v1/connectors/{provider}', {
    params: { path: { provider }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function syncConnector(provider: ConnectorProvider): Promise<ConnectorSyncRun> {
  const api = createApi();
  const result = await api.POST('/v1/connectors/{provider}/sync', {
    params: { path: { provider }, header: await mutationHeaders(newIdempotencyKey()) },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listConnectorRuns(
  provider: ConnectorProvider,
  limit: number = RUNS_PAGE_SIZE,
): Promise<ConnectorSyncRun[]> {
  const api = createApi();
  const result = await api.GET('/v1/connectors/{provider}/runs', {
    params: { path: { provider }, query: { limit }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getReadinessReport(): Promise<ReadinessReport> {
  const api = createApi();
  const result = await api.GET('/v1/diagnostics/readiness', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function saveReadinessSnapshot(): Promise<ReadinessSnapshot> {
  const api = createApi();
  const result = await api.POST('/v1/diagnostics/readiness/snapshots', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// Connect asks the server for the provider consent page, then leaves the app.
// goTo is the single place that touches window.location so tests can mock it.
export async function connectProvider(provider: ConnectorProvider): Promise<void> {
  const { authorize_url } = await startConnectorAuthorize(provider);
  goTo(authorize_url);
}

// ------------------------------------------------------- callback capture
//
// The provider sends the person back to /connect/callback?code=...&state=...
// (or ?error=... when they say no). The pair moves to sessionStorage before
// any sign-in redirect can drop it, the same pattern the invite page uses.

export const CONNECT_CALLBACK_KEY = 'bc.connect.callback';

export type ConnectCallbackParams = {
  code: string | null;
  state: string | null;
  error: string | null;
};

function readCallbackQuery(): ConnectCallbackParams {
  if (typeof window === 'undefined') return { code: null, state: null, error: null };
  const params = new URLSearchParams(window.location.search);
  return {
    code: params.get('code'),
    state: params.get('state'),
    error: params.get('error'),
  };
}

// Moves the callback query into sessionStorage and removes it from the
// visible URL. Safe to call more than once: with no query it returns the
// stored values.
export function captureConnectCallback(): ConnectCallbackParams | null {
  if (typeof window === 'undefined') return null;
  try {
    const query = readCallbackQuery();
    if (query.code !== null || query.state !== null || query.error !== null) {
      window.sessionStorage.setItem(CONNECT_CALLBACK_KEY, JSON.stringify(query));
      // Strip only the callback params, keep any unrelated query keys.
      const params = new URLSearchParams(window.location.search);
      params.delete('code');
      params.delete('state');
      params.delete('error');
      const rest = params.toString();
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${rest === '' ? '' : `?${rest}`}`,
      );
      return query;
    }
    const raw = window.sessionStorage.getItem(CONNECT_CALLBACK_KEY);
    if (raw === null) return null;
    const stored = JSON.parse(raw) as ConnectCallbackParams;
    return {
      code: typeof stored.code === 'string' ? stored.code : null,
      state: typeof stored.state === 'string' ? stored.state : null,
      error: typeof stored.error === 'string' ? stored.error : null,
    };
  } catch {
    return readCallbackQuery();
  }
}

export function forgetConnectCallback(): void {
  try {
    window.sessionStorage.removeItem(CONNECT_CALLBACK_KEY);
  } catch {
    // Storage blocked; the stale value is ignored on the next visit anyway.
  }
}

// ----------------------------------------------------------------- wording

export function providerName(provider: ConnectorProvider): string {
  return provider === 'hubspot' ? 'HubSpot' : 'Pipedrive';
}

// Card badge text for one provider, in the order the states can appear.
export function providerStateLabel(info: ConnectorProviderInfo): string {
  if (!info.configured) return 'Not set up on this server';
  if (info.account === null) return 'Not connected';
  switch (info.account.status) {
    case 'connected':
      return 'Connected';
    case 'error':
      return 'Needs attention';
    case 'disconnected':
      return 'Not connected';
  }
}

export function runStateLabel(state: ConnectorSyncState): string {
  switch (state) {
    case 'QUEUED':
      return 'Waiting';
    case 'RUNNING':
      return 'Running';
    case 'DONE':
      return 'Done';
    case 'FAILED':
      return 'Failed';
  }
}

const SYNC_TABLE_LABELS: Record<string, string> = {
  contacts: 'Contacts',
  companies: 'Companies',
  deals: 'Deals',
};

export function syncTableLabel(table: string): string {
  return SYNC_TABLE_LABELS[table] ?? recordTypeLabel(table);
}

export function readinessLevelLabel(level: number | null): string {
  switch (level) {
    case 1:
      return 'Needs repair';
    case 2:
      return 'Fragile';
    case 3:
      return 'Usable';
    case 4:
      return 'Solid';
    case 5:
      return 'Ready';
    default:
      return 'No data';
  }
}

export function recommendationLabel(recommendation: ReadinessRecommendation): string {
  switch (recommendation) {
    case 'fix_now':
      return 'Fix now';
    case 'next':
      return 'Next';
    case 'leave':
      return 'Leave';
    case 'no_data':
      return 'No data';
  }
}

// Metric example links open the record panel for the record's type. The
// metric key decides the type; unknown keys fall back to the workspace list.
const METRIC_EXAMPLE_TYPES: Record<string, 'contact' | 'company' | 'deal'> = {
  contacts_with_email: 'contact',
  emails_valid: 'contact',
  contacts_with_name: 'contact',
  duplicate_emails: 'contact',
  contacts_with_company: 'contact',
  deals_have_amount: 'deal',
  deals_have_close_date: 'deal',
  stale_open_deals: 'deal',
  deals_with_contact: 'deal',
};

export function metricExampleType(metricKey: string): 'contact' | 'company' | 'deal' | null {
  return METRIC_EXAMPLE_TYPES[metricKey] ?? null;
}

export function metricExampleHref(metricKey: string, id: string): string {
  const type = metricExampleType(metricKey);
  if (type === null) return '/workspace';
  return `/workspace?record=${encodeURIComponent(id)}`;
}

// The action link lands on the workspace list filtered to the records the
// metric counts. filter_ast is optional on the contract; without it the link
// opens the plain list for that record type.
export function readinessActionHref(action: ReadinessAction): string {
  const params = new URLSearchParams({ type: action.type_key });
  const ast: unknown = action.filter_ast;
  if (isFilterAst(ast)) {
    params.set('filter', JSON.stringify(ast));
  }
  return `/workspace?${params.toString()}`;
}

export function formatMetricValue(metric: ReadinessMetric): string {
  if (metric.value === null) return 'No data';
  if (metric.unit === 'percent') return `${metric.value}%`;
  return metric.value.toLocaleString('en-US');
}

// "x of y" under a metric when the contract fills both counts.
export function metricCountsText(metric: ReadinessMetric): string | null {
  if (metric.count === null || metric.total === null) return null;
  return `${metric.count.toLocaleString('en-US')} of ${metric.total.toLocaleString('en-US')}`;
}
