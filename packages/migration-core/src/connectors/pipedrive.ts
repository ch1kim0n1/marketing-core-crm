import {
  ConnectorError,
  basicAuth,
  fetchJson,
  isRecord,
  parseTokens,
  postForm,
  tokenFields,
  type ApiRow,
  type ExportLookups,
  type ProviderCallContext,
  type ProviderDefinition,
  type ProviderEndpoints,
  type ProviderTable,
} from './types.ts';

// Pipedrive connector (CONTRACTS m11c section 3). Read-only pull of persons,
// organizations and deals through the API v1 endpoints on the account's own
// api_domain, written back out as a CSV in the exact layout of a Pipedrive
// export (fixture f15 headers). The api_domain is validated on every use:
// https only and the host must end with .pipedrive.com, unless the provider
// was built with allowInsecure for tests.

const DEFAULT_ENDPOINTS: ProviderEndpoints = {
  authUrl: 'https://oauth.pipedrive.com/oauth/authorize',
  tokenUrl: 'https://oauth.pipedrive.com/oauth/token',
  apiBaseUrl: null,
};

const ENDPOINT_NAMES = {
  persons: 'persons',
  organizations: 'organizations',
  deals: 'deals',
} as const;

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

// Pipedrive person fields like email and phone are arrays of
// { value, label, primary } in API v1; older shapes are plain strings.
function firstValue(field: unknown): string {
  if (Array.isArray(field)) {
    const primary = field.find((entry) => isRecord(entry) && entry.primary === true);
    const pick = primary ?? field[0];
    if (isRecord(pick)) return cellText(pick.value);
    return cellText(pick);
  }
  if (isRecord(field)) return cellText(field.value);
  return cellText(field);
}

function dateOnly(raw: string): string {
  if (raw === '') return '';
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? raw;
}

function named(lookups: ExportLookups, kind: 'persons' | 'organizations', id: unknown): string {
  const key = cellText(id);
  if (key === '') return '';
  const map = kind === 'persons' ? lookups.persons : lookups.organizations;
  return map?.get(key) ?? key;
}

function stageName(lookups: ExportLookups, stageId: unknown): string {
  const key = cellText(stageId);
  if (key === '') return '';
  return lookups.stages?.get(key) ?? key;
}

const TABLES: readonly ProviderTable[] = [
  {
    key: 'persons',
    headers: [
      'Person - ID',
      'Person - Name',
      'Person - First name',
      'Person - Last name',
      'Person - Email',
      'Person - Phone',
      'Person - Mobile',
      'Person - Owner',
      'Person - Add time',
      'Person - Update time',
      'Organization',
      'Group',
      'Label',
    ],
    toCells: (row, lookups) => [
      cellText(row.id),
      cellText(row.name),
      cellText(row.first_name),
      cellText(row.last_name),
      firstValue(row.email),
      firstValue(row.phone),
      firstValue(row.mobile),
      cellText(row.owner_id),
      cellText(row.add_time),
      cellText(row.update_time),
      named(lookups, 'organizations', row.org_id ?? row.organization_id),
      cellText(row.group),
      cellText(row.label),
    ],
  },
  {
    key: 'organizations',
    headers: [
      'Organization - ID',
      'Organization - Name',
      'Organization - People count',
      'Organization - Owner',
      'Organization - Add time',
      'Organization - Update time',
      'Organization - Address',
      'Organization - City',
      'Organization - Country',
      'Organization - Phone',
    ],
    toCells: (row) => [
      cellText(row.id),
      cellText(row.name),
      cellText(row.people_count),
      cellText(row.owner_id),
      cellText(row.add_time),
      cellText(row.update_time),
      cellText(row.address),
      cellText(row.city),
      cellText(row.country),
      firstValue(row.phone),
    ],
  },
  {
    key: 'deals',
    headers: [
      'Deal - ID',
      'Deal - Title',
      'Deal - Value',
      'Deal - Currency',
      'Deal - Stage',
      'Deal - Expected close date',
      'Deal - Person',
      'Deal - Organization',
      'Deal - Owner',
      'Deal - Add time',
      'Deal - Update time',
      'Deal - Status',
      'Deal - Probability',
    ],
    toCells: (row, lookups) => [
      cellText(row.id),
      cellText(row.title),
      cellText(row.value),
      cellText(row.currency),
      stageName(lookups, row.stage_id),
      dateOnly(cellText(row.expected_close_date)),
      named(lookups, 'persons', row.person_id),
      named(lookups, 'organizations', row.org_id ?? row.organization_id),
      cellText(row.owner_id),
      cellText(row.add_time),
      cellText(row.update_time),
      cellText(row.status),
      cellText(row.probability),
    ],
  },
];

// The account api_domain must be https and its host must end with
// .pipedrive.com. Without this check a poisoned token response could point
// the worker at an arbitrary host (SSRF). allowInsecure skips it for tests.
export function pipedriveApiBase(apiBase: string | null, allowInsecure: boolean): string {
  if (apiBase === null || apiBase === '') {
    throw new ConnectorError('invalid_api_domain', 'The provider connection has no API address.');
  }
  const trimmed = apiBase.replace(/\/+$/, '');
  if (allowInsecure) return trimmed;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConnectorError('invalid_api_domain', 'The provider returned an address that is not allowed.');
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.pipedrive.com')) {
    throw new ConnectorError('invalid_api_domain', 'The provider returned an address that is not allowed.');
  }
  return url.origin;
}

function dataArray(body: unknown): ApiRow[] {
  if (!isRecord(body)) {
    throw new ConnectorError('bad_response', 'The provider sent an answer that is not JSON.');
  }
  // API v1 wraps lists in { success, data }; accept a bare array too.
  const list = Array.isArray(body) ? body : body.data;
  if (!Array.isArray(list)) {
    throw new ConnectorError('bad_response', 'The provider sent an answer without a data list.');
  }
  return list.filter(isRecord);
}

function paginationOf(body: unknown): { more: boolean; nextStart: number | null } {
  if (!isRecord(body) || !isRecord(body.additional_data)) return { more: false, nextStart: null };
  const pagination = body.additional_data.pagination;
  if (!isRecord(pagination)) return { more: false, nextStart: null };
  const nextStart = typeof pagination.next_start === 'number' ? pagination.next_start : null;
  return { more: pagination.more_items_in_collection === true, nextStart };
}

async function* listPipedrive(
  ctx: ProviderCallContext,
  allowInsecure: boolean,
  endpoint: string,
): AsyncIterable<ApiRow> {
  const apiBase = pipedriveApiBase(ctx.apiBase ?? null, allowInsecure);
  let start = 0;
  for (;;) {
    const url = `${apiBase}/api/v1/${endpoint}?start=${start}&limit=100`;
    const body = await fetchJson(ctx.fetch, url, {
      headers: { authorization: `Bearer ${ctx.accessToken}`, accept: 'application/json' },
    });
    const rows = dataArray(body);
    for (const row of rows) yield row;
    const page = paginationOf(body);
    if (!page.more || rows.length === 0) return;
    start = page.nextStart ?? start + rows.length;
  }
}

async function listAll(
  ctx: ProviderCallContext,
  allowInsecure: boolean,
  endpoint: string,
  limit: number,
): Promise<ApiRow[]> {
  const apiBase = pipedriveApiBase(ctx.apiBase ?? null, allowInsecure);
  const rows: ApiRow[] = [];
  let start = 0;
  for (;;) {
    const url = `${apiBase}/api/v1/${endpoint}?start=${start}&limit=${limit}`;
    const body = await fetchJson(ctx.fetch, url, {
      headers: { authorization: `Bearer ${ctx.accessToken}`, accept: 'application/json' },
    });
    const page = dataArray(body);
    rows.push(...page);
    const paging = paginationOf(body);
    if (!paging.more || page.length === 0) return rows;
    start = paging.nextStart ?? start + page.length;
  }
}

export interface PipedriveProviderOptions {
  endpoints?: Partial<ProviderEndpoints>;
  allowInsecure?: boolean;
}

export function createPipedriveProvider(options: PipedriveProviderOptions = {}): ProviderDefinition {
  const endpoints: ProviderEndpoints = { ...DEFAULT_ENDPOINTS, ...options.endpoints };
  const allowInsecure = options.allowInsecure === true;

  return {
    id: 'pipedrive',
    name: 'Pipedrive',
    scopes: '',
    endpoints,
    allowInsecure,
    tables: TABLES,

    authorizeUrl({ state, redirectUri, clientId }) {
      const url = new URL(endpoints.authUrl);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      return url.toString();
    },

    async exchangeCode(fetch, { code, redirectUri, clientId, clientSecret }) {
      const body = await postForm(
        fetch,
        endpoints.tokenUrl,
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        },
        { authorization: basicAuth(clientId, clientSecret) },
      );
      const tokens = parseTokens(body, { apiBase: null, scopes: [] });
      const fields = tokenFields(body);
      const domain = typeof fields.api_domain === 'string' ? fields.api_domain : null;
      return { ...tokens, api_base: pipedriveApiBase(domain, allowInsecure) };
    },

    async refresh(fetch, { refreshToken, clientId, clientSecret, apiBase }) {
      const body = await postForm(
        fetch,
        endpoints.tokenUrl,
        {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        },
        { authorization: basicAuth(clientId, clientSecret) },
      );
      const tokens = parseTokens(body, { apiBase: null, scopes: [] });
      const fields = tokenFields(body);
      const domain = typeof fields.api_domain === 'string' ? fields.api_domain : apiBase ?? null;
      return { ...tokens, api_base: pipedriveApiBase(domain, allowInsecure) };
    },

    async revoke(fetch, { refreshToken, clientId, clientSecret }) {
      if (refreshToken === null || refreshToken === '') return false;
      try {
        const response = await fetch(endpoints.tokenUrl, {
          method: 'DELETE',
          headers: {
            authorization: basicAuth(clientId, clientSecret),
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: new URLSearchParams({ refresh_token: refreshToken }).toString(),
        });
        return response.ok || response.status === 404;
      } catch {
        return false;
      }
    },

    listTable(ctx, table) {
      const endpoint = ENDPOINT_NAMES[table as keyof typeof ENDPOINT_NAMES];
      if (endpoint === undefined) {
        throw new ConnectorError('bad_response', `Unknown Pipedrive table "${table}".`);
      }
      return listPipedrive(ctx, allowInsecure, endpoint);
    },

    async loadLookups(ctx) {
      const stages = new Map<string, string>();
      for (const row of await listAll(ctx, allowInsecure, 'stages', 100)) {
        const id = cellText(row.id);
        const name = cellText(row.name);
        if (id !== '' && name !== '') stages.set(id, name);
      }
      return { stages };
    },

    collectLookups(table, rows) {
      const kind = table === 'persons' ? 'persons' : table === 'organizations' ? 'organizations' : null;
      if (kind === null) return {};
      const map = new Map<string, string>();
      for (const row of rows) {
        const id = cellText(row.id);
        const name = cellText(row.name);
        if (id !== '' && name !== '') map.set(id, name);
      }
      return kind === 'persons' ? { persons: map } : { organizations: map };
    },
  };
}
