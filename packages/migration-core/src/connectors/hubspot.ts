import {
  ConnectorError,
  fetchJson,
  isRecord,
  parseTokens,
  postForm,
  type ApiRow,
  type ProviderCallContext,
  type ProviderDefinition,
  type ProviderEndpoints,
  type ProviderTable,
} from './types.ts';

// HubSpot connector (CONTRACTS m11c section 3). Read-only pull of contacts,
// companies and deals through the CRM v3 objects API, written back out as a
// CSV in the exact layout of a HubSpot export (fixture f14 headers).

export const HUBSPOT_SCOPES =
  'crm.objects.contacts.read crm.objects.companies.read crm.objects.deals.read';

const DEFAULT_ENDPOINTS: ProviderEndpoints = {
  authUrl: 'https://app.hubspot.com/oauth/authorize',
  tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
  apiBaseUrl: null,
};
const DEFAULT_API_BASE = 'https://api.hubapi.com';

const OBJECT_NAMES = {
  contacts: 'contacts',
  companies: 'companies',
  deals: 'deals',
} as const;

// Properties requested per object and mapped to export columns below. Owner
// columns carry the owner id; resolving owner names would need extra calls.
const REQUESTED_PROPERTIES: Record<keyof typeof OBJECT_NAMES, readonly string[]> = {
  contacts: [
    'firstname',
    'lastname',
    'email',
    'phone',
    'mobilephone',
    'jobtitle',
    'company',
    'lifecyclestage',
    'hs_lead_status',
    'hs_analytics_source',
    'hs_analytics_source_data_1',
    'createdate',
    'hs_lastmodifieddate',
    'hubspot_owner_id',
  ],
  companies: [
    'name',
    'domain',
    'phone',
    'industry',
    'city',
    'numberofemployees',
    'annualrevenue',
    'createdate',
    'hs_lastmodifieddate',
    'hubspot_owner_id',
    'description',
  ],
  deals: [
    'dealname',
    'dealstage',
    'pipeline',
    'amount',
    'deal_currency_code',
    'closedate',
    'createdate',
    'hubspot_owner_id',
    'description',
  ],
};

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function propertiesOf(row: ApiRow): Record<string, unknown> {
  return isRecord(row.properties) ? row.properties : {};
}

function prop(row: ApiRow, name: string): string {
  return cellText(propertiesOf(row)[name]);
}

// HubSpot dates arrive as epoch milliseconds or ISO text; exports use
// YYYY-MM-DD.
function dateOnly(raw: string): string {
  if (raw === '') return '';
  if (/^\d{10,13}$/.test(raw)) {
    const ms = raw.length === 10 ? Number(raw) * 1000 : Number(raw);
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
  }
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? raw;
}

function dateProp(row: ApiRow, name: string): string {
  return dateOnly(prop(row, name));
}

function idOf(row: ApiRow): string {
  return cellText(row.id);
}

const TABLES: readonly ProviderTable[] = [
  {
    key: 'contacts',
    headers: [
      'Record ID',
      'First Name',
      'Last Name',
      'Email',
      'Phone Number',
      'Mobile Phone Number',
      'Job Title',
      'Company Name',
      'Lifecycle Stage',
      'Lead Status',
      'Original Source',
      'Original Traffic Source',
      'Create Date',
      'Last Activity Date',
      'Contact owner',
    ],
    toCells: (row) => [
      idOf(row),
      prop(row, 'firstname'),
      prop(row, 'lastname'),
      prop(row, 'email'),
      prop(row, 'phone'),
      prop(row, 'mobilephone'),
      prop(row, 'jobtitle'),
      prop(row, 'company'),
      prop(row, 'lifecyclestage'),
      prop(row, 'hs_lead_status'),
      prop(row, 'hs_analytics_source'),
      prop(row, 'hs_analytics_source_data_1'),
      dateProp(row, 'createdate'),
      dateProp(row, 'hs_lastmodifieddate'),
      prop(row, 'hubspot_owner_id'),
    ],
  },
  {
    key: 'companies',
    headers: [
      'Record ID',
      'Company name',
      'Company Domain Name',
      'Phone Number',
      'Industry',
      'City',
      'Number of Employees',
      'Annual Revenue',
      'Create Date',
      'Last Activity Date',
      'Company owner',
      'Description',
    ],
    toCells: (row) => [
      idOf(row),
      prop(row, 'name'),
      prop(row, 'domain'),
      prop(row, 'phone'),
      prop(row, 'industry'),
      prop(row, 'city'),
      prop(row, 'numberofemployees'),
      prop(row, 'annualrevenue'),
      dateProp(row, 'createdate'),
      dateProp(row, 'hs_lastmodifieddate'),
      prop(row, 'hubspot_owner_id'),
      prop(row, 'description'),
    ],
  },
  {
    key: 'deals',
    headers: [
      'Record ID',
      'Deal Name',
      'Deal Stage',
      'Pipeline',
      'Amount',
      'Currency',
      'Close Date',
      'Create Date',
      'Deal owner',
      'Deal description',
    ],
    toCells: (row) => [
      idOf(row),
      prop(row, 'dealname'),
      prop(row, 'dealstage'),
      prop(row, 'pipeline'),
      prop(row, 'amount'),
      prop(row, 'deal_currency_code'),
      dateProp(row, 'closedate'),
      dateProp(row, 'createdate'),
      prop(row, 'hubspot_owner_id'),
      prop(row, 'description'),
    ],
  },
];

async function* listHubSpotObjects(
  ctx: ProviderCallContext,
  table: keyof typeof OBJECT_NAMES,
): AsyncIterable<ApiRow> {
  const base = ctx.apiBase ?? DEFAULT_API_BASE;
  const properties = REQUESTED_PROPERTIES[table].join(',');
  let after: string | undefined;
  for (;;) {
    const url = new URL(`${base}/crm/v3/objects/${OBJECT_NAMES[table]}`);
    url.searchParams.set('limit', '100');
    if (after !== undefined) url.searchParams.set('after', after);
    url.searchParams.set('properties', properties);
    const body = await fetchJson(ctx.fetch, url.toString(), {
      headers: { authorization: `Bearer ${ctx.accessToken}`, accept: 'application/json' },
    });
    if (!isRecord(body) || !Array.isArray(body.results)) {
      throw new ConnectorError('bad_response', 'The provider sent an answer without results.');
    }
    for (const item of body.results) {
      if (isRecord(item)) yield item;
    }
    const paging = isRecord(body.paging) ? body.paging : {};
    const next = isRecord(paging.next) ? paging.next : {};
    after = typeof next.after === 'string' && next.after !== '' ? next.after : undefined;
    if (after === undefined) return;
  }
}

export interface HubSpotProviderOptions {
  endpoints?: Partial<ProviderEndpoints>;
  allowInsecure?: boolean;
}

export function createHubSpotProvider(options: HubSpotProviderOptions = {}): ProviderDefinition {
  const endpoints: ProviderEndpoints = { ...DEFAULT_ENDPOINTS, ...options.endpoints };
  const scopes = HUBSPOT_SCOPES.split(' ');

  return {
    id: 'hubspot',
    name: 'HubSpot',
    scopes: HUBSPOT_SCOPES,
    endpoints,
    allowInsecure: options.allowInsecure === true,
    tables: TABLES,

    authorizeUrl({ state, redirectUri, clientId }) {
      const url = new URL(endpoints.authUrl);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', HUBSPOT_SCOPES);
      url.searchParams.set('state', state);
      return url.toString();
    },

    async exchangeCode(fetch, { code, redirectUri, clientId, clientSecret }) {
      const body = await postForm(fetch, endpoints.tokenUrl, {
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code,
      });
      return parseTokens(body, { apiBase: endpoints.apiBaseUrl, scopes });
    },

    async refresh(fetch, { refreshToken, clientId, clientSecret }) {
      const body = await postForm(fetch, endpoints.tokenUrl, {
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });
      return parseTokens(body, { apiBase: endpoints.apiBaseUrl, scopes });
    },

    async revoke(fetch, { accessToken, refreshToken, apiBase }) {
      // HubSpot revokes through the refresh token endpoint; an access token
      // alone cannot be revoked there.
      if (refreshToken === null || refreshToken === '') return false;
      const base = apiBase ?? endpoints.apiBaseUrl ?? DEFAULT_API_BASE;
      try {
        const response = await fetch(
          `${base}/oauth/v1/refresh-tokens/${encodeURIComponent(refreshToken)}`,
          {
            method: 'DELETE',
            headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
          },
        );
        return response.ok || response.status === 404;
      } catch {
        return false;
      }
    },

    listTable(ctx, table) {
      const key = table as keyof typeof OBJECT_NAMES;
      if (OBJECT_NAMES[key] === undefined) {
        throw new ConnectorError('bad_response', `Unknown HubSpot table "${table}".`);
      }
      return listHubSpotObjects(ctx, key);
    },
  };
}
