import type { ConnectorProvider } from '@bc/contracts';

// Shared shapes for the read-only CRM connectors (CONTRACTS m11c section 3).
// Everything here is pure: fetch is always injected and nothing reads env,
// the database or the filesystem. Provider response bodies are never copied
// into errors, so callers can log error messages safely.

export type ConnectorFetch = typeof fetch;

/** One API object as returned by the provider. HubSpot wraps fields in `properties`. */
export type ApiRow = Record<string, unknown>;

export interface ConnectorTokens {
  access_token: string;
  refresh_token: string | null;
  /** Seconds until the access token expires; null when the provider does not say. */
  expires_in: number | null;
  /** Pipedrive: the account api_domain (validated). HubSpot: the configured API base override or null. */
  api_base: string | null;
  display_name: string | null;
  scopes: string[];
}

export interface ProviderEndpoints {
  authUrl: string;
  tokenUrl: string;
  /** Test override for the data API host; null means the provider default. */
  apiBaseUrl: string | null;
}

/** Name lookups the CSV export needs that a single table's rows cannot provide. */
export interface ExportLookups {
  /** Pipedrive person id -> display name. */
  persons?: ReadonlyMap<string, string>;
  /** Pipedrive organization id -> display name. */
  organizations?: ReadonlyMap<string, string>;
  /** Pipedrive stage id -> stage name. */
  stages?: ReadonlyMap<string, string>;
}

export interface ProviderTable {
  key: string;
  /** Exact header row of the provider's own export, matching fixtures f14 and f15. */
  headers: readonly string[];
  /** One API row -> cell values in header order. */
  toCells(row: ApiRow, lookups: ExportLookups): string[];
}

export interface ProviderCallContext {
  fetch: ConnectorFetch;
  accessToken: string;
  /** Effective API base: the account api_domain for Pipedrive, the override or default for HubSpot. */
  apiBase?: string | null;
}

export interface ProviderDefinition {
  readonly id: ConnectorProvider;
  readonly name: string;
  /** Space separated scopes for the authorize URL (HubSpot); empty for Pipedrive. */
  readonly scopes: string;
  readonly endpoints: ProviderEndpoints;
  /** Test-only escape hatch: skips the Pipedrive api_domain checks and allows http overrides. */
  readonly allowInsecure: boolean;
  authorizeUrl(input: { state: string; redirectUri: string; clientId: string }): string;
  exchangeCode(
    fetch: ConnectorFetch,
    input: { code: string; redirectUri: string; clientId: string; clientSecret: string },
  ): Promise<ConnectorTokens>;
  refresh(
    fetch: ConnectorFetch,
    input: { refreshToken: string; clientId: string; clientSecret: string; apiBase?: string | null },
  ): Promise<ConnectorTokens>;
  /** Best effort revoke. Resolves true only when the provider confirmed; never throws. */
  revoke(
    fetch: ConnectorFetch,
    input: {
      accessToken: string;
      refreshToken: string | null;
      clientId: string;
      clientSecret: string;
      apiBase?: string | null;
    },
  ): Promise<boolean>;
  /** Paged read of one table's API objects. Throws ConnectorError on failure. */
  listTable(ctx: ProviderCallContext, table: string): AsyncIterable<ApiRow>;
  /** Extra lookups the CSV export needs (Pipedrive stage names). Fetched once per sync. */
  loadLookups?(ctx: ProviderCallContext): Promise<ExportLookups>;
  /** Pull id -> label pairs out of a finished table's rows so later tables can resolve names. */
  collectLookups?(table: string, rows: readonly ApiRow[]): ExportLookups;
  readonly tables: readonly ProviderTable[];
}

// ---------------------------------------------------------------- errors

export type ConnectorErrorKind =
  /** 401 or 403: the saved connection was rejected. */
  | 'unauthorized'
  /** 429: the provider asked us to wait. */
  | 'rate_limited'
  /** 5xx: the provider failed on its side. */
  | 'server_error'
  /** fetch itself failed: DNS, TLS or timeout. */
  | 'network'
  /** Non-2xx other than the above, or a body that is not the expected JSON. */
  | 'bad_response'
  /** A stored or returned API base failed validation (Pipedrive api_domain). */
  | 'invalid_api_domain'
  /** The row cap for one table was exceeded. */
  | 'row_limit';

export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  readonly status: number | null;
  readonly retryAfterSecs: number | null;

  constructor(
    kind: ConnectorErrorKind,
    message: string,
    options?: { status?: number | null; retryAfterSecs?: number | null },
  ) {
    super(message);
    this.name = 'ConnectorError';
    this.kind = kind;
    this.status = options?.status ?? null;
    this.retryAfterSecs = options?.retryAfterSecs ?? null;
  }
}

// ---------------------------------------------------------------- http helpers

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function retryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (raw === null) return null;
  const secs = Number.parseInt(raw, 10);
  return Number.isFinite(secs) && secs >= 0 ? secs : null;
}

export function connectorErrorForStatus(status: number, retryAfterSecs: number | null): ConnectorError {
  if (status === 401 || status === 403) {
    return new ConnectorError('unauthorized', 'The provider rejected the connection.', { status });
  }
  if (status === 429) {
    return new ConnectorError('rate_limited', 'The provider asked us to wait before trying again.', {
      status,
      retryAfterSecs,
    });
  }
  if (status >= 500) {
    return new ConnectorError('server_error', 'The provider had a server error.', { status });
  }
  return new ConnectorError('bad_response', 'The provider sent an unexpected answer.', { status });
}

/**
 * fetch + status mapping + JSON parse. Error messages never carry the
 * response body, the URL or any credential.
 */
export async function fetchJson(
  fetchImpl: ConnectorFetch,
  url: string,
  init?: RequestInit,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch {
    throw new ConnectorError('network', 'The provider could not be reached.');
  }
  if (!response.ok) {
    throw connectorErrorForStatus(response.status, retryAfterSeconds(response));
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new ConnectorError('bad_response', 'The provider sent an answer that is not JSON.');
  }
}

export function postForm(
  fetchImpl: ConnectorFetch,
  url: string,
  fields: Record<string, string>,
  headers?: Record<string, string>,
): Promise<unknown> {
  return fetchJson(fetchImpl, url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

export function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`;
}

/**
 * Token endpoint replies differ per provider: HubSpot is flat, Pipedrive may
 * wrap fields in { success, data }. Merge both so callers see one shape.
 */
export function tokenFields(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) {
    throw new ConnectorError('bad_response', 'The provider sent an answer that is not JSON.');
  }
  const data = isRecord(body.data) ? body.data : {};
  return { ...body, ...data };
}

export function parseTokens(
  body: unknown,
  fallback: { apiBase: string | null; scopes: string[] },
): ConnectorTokens {
  const fields = tokenFields(body);
  const accessToken = str(fields.access_token);
  if (accessToken === null) {
    throw new ConnectorError('bad_response', 'The provider did not return an access token.');
  }
  return {
    access_token: accessToken,
    refresh_token: str(fields.refresh_token),
    expires_in: num(fields.expires_in),
    api_base: fallback.apiBase,
    display_name: str(fields.display_name) ?? str(fields.company_name),
    scopes: fallback.scopes,
  };
}
