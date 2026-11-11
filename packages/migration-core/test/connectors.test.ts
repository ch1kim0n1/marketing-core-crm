import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ImportTargetType } from '@bc/contracts';
import { describe, expect, it } from 'vitest';

import {
  ConnectorError,
  createHubSpotProvider,
  createPipedriveProvider,
  getProvider,
  parseArtifact,
  profileArtifact,
  proposeMapping,
  providerConfigFromEnv,
  toExportCsv,
  type ApiRow,
  type ConnectorFetch,
  type ExportLookups,
  type ImportLimits,
  type SourceRow,
} from '../src/index.ts';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures/imports/', import.meta.url));
const OBJECT_TYPES = fileURLToPath(new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

const ARTIFACT_ID = '00000000-0000-4000-8000-0000000000cc';
const RELATION_TYPE_KEYS = ['contact_company'];
const CLIENT_SECRET = 'unit-test-secret-not-real';

interface ObjectTypesFixture {
  object_types: Array<{ key: string; version: number; schema_json: Record<string, unknown> }>;
}

function targetTypes(): ImportTargetType[] {
  const fixture = JSON.parse(readFileSync(OBJECT_TYPES, 'utf8')) as ObjectTypesFixture;
  return fixture.object_types.map((t, i) => ({
    id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
    key: t.key,
    version: t.version,
    schema_json: t.schema_json,
    status: 'published',
  }));
}

interface CapturedRequest {
  url: string;
  init: RequestInit | undefined;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function fakeFetch(
  handler: (request: CapturedRequest) => Response | Promise<Response>,
): { fetchImpl: ConnectorFetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const request: CapturedRequest = { url: String(input), init };
    requests.push(request);
    return handler(request);
  }) as unknown as ConnectorFetch;
  return { fetchImpl, requests };
}

function formFields(init: RequestInit | undefined): URLSearchParams {
  return new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
}

async function collect(iter: AsyncIterable<ApiRow>): Promise<ApiRow[]> {
  const rows: ApiRow[] = [];
  for await (const row of iter) rows.push(row);
  return rows;
}

// ---------------------------------------------------------------- OAuth URLs

describe('authorizeUrl', () => {
  const redirect = 'https://app.example.test/connect/callback';

  it('hubspot carries client_id, redirect_uri, scope and state but never a secret', () => {
    const url = new URL(getProvider('hubspot').authorizeUrl({ state: 'st8', redirectUri: redirect, clientId: 'hs-client' }));
    expect(url.origin + url.pathname).toBe('https://app.hubspot.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('hs-client');
    expect(url.searchParams.get('redirect_uri')).toBe(redirect);
    expect(url.searchParams.get('state')).toBe('st8');
    const scope = url.searchParams.get('scope') ?? '';
    for (const s of ['crm.objects.contacts.read', 'crm.objects.companies.read', 'crm.objects.deals.read']) {
      expect(scope).toContain(s);
    }
    expect(url.toString()).not.toContain('secret');
    expect(url.searchParams.get('client_secret')).toBeNull();
  });

  it('pipedrive carries client_id, redirect_uri and state with no scope', () => {
    const url = new URL(getProvider('pipedrive').authorizeUrl({ state: 'st9', redirectUri: redirect, clientId: 'pd-client' }));
    expect(url.origin + url.pathname).toBe('https://oauth.pipedrive.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('pd-client');
    expect(url.searchParams.get('redirect_uri')).toBe(redirect);
    expect(url.searchParams.get('state')).toBe('st9');
    expect(url.searchParams.get('scope')).toBeNull();
    expect(url.searchParams.get('client_secret')).toBeNull();
  });
});

// ------------------------------------------------------- token exchange/refresh

describe('token exchange and refresh request shapes', () => {
  it('hubspot exchange posts the secret in the form body, never the URL', async () => {
    const provider = createHubSpotProvider({
      endpoints: { tokenUrl: 'https://tokens.example.test/oauth/v1/token' },
    });
    const { fetchImpl, requests } = fakeFetch(() =>
      jsonResponse(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 1800 }),
    );
    const tokens = await provider.exchangeCode(fetchImpl, {
      code: 'auth-code-1',
      redirectUri: 'https://app.example.test/connect/callback',
      clientId: 'hs-client',
      clientSecret: CLIENT_SECRET,
    });
    expect(tokens.access_token).toBe('at-1');
    expect(tokens.refresh_token).toBe('rt-1');
    expect(tokens.expires_in).toBe(1800);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe('https://tokens.example.test/oauth/v1/token');
    expect(req.url).not.toContain(CLIENT_SECRET);
    expect(req.init?.method).toBe('POST');
    const headers = new Headers(req.init?.headers);
    expect(headers.get('content-type')).toContain('application/x-www-form-urlencoded');
    const fields = formFields(req.init);
    expect(fields.get('grant_type')).toBe('authorization_code');
    expect(fields.get('client_id')).toBe('hs-client');
    expect(fields.get('client_secret')).toBe(CLIENT_SECRET);
    expect(fields.get('redirect_uri')).toBe('https://app.example.test/connect/callback');
    expect(fields.get('code')).toBe('auth-code-1');
  });

  it('hubspot refresh posts grant_type refresh_token with the secret in the body', async () => {
    const provider = createHubSpotProvider({
      endpoints: { tokenUrl: 'https://tokens.example.test/oauth/v1/token' },
    });
    const { fetchImpl, requests } = fakeFetch(() =>
      jsonResponse(200, { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 1800 }),
    );
    const tokens = await provider.refresh(fetchImpl, {
      refreshToken: 'rt-1',
      clientId: 'hs-client',
      clientSecret: CLIENT_SECRET,
    });
    expect(tokens.access_token).toBe('at-2');
    const req = requests[0]!;
    expect(req.url).not.toContain(CLIENT_SECRET);
    const fields = formFields(req.init);
    expect(fields.get('grant_type')).toBe('refresh_token');
    expect(fields.get('refresh_token')).toBe('rt-1');
    expect(fields.get('client_secret')).toBe(CLIENT_SECRET);
  });

  it('pipedrive exchange uses Basic auth and keeps the secret out of body and URL', async () => {
    const provider = createPipedriveProvider({
      endpoints: { tokenUrl: 'https://oauth.example.test/oauth/token' },
      allowInsecure: true,
    });
    const { fetchImpl, requests } = fakeFetch(() =>
      jsonResponse(200, {
        success: true,
        data: {
          access_token: 'pd-at',
          refresh_token: 'pd-rt',
          expires_in: 3600,
          api_domain: 'https://acme.pipedrive.com',
        },
      }),
    );
    const tokens = await provider.exchangeCode(fetchImpl, {
      code: 'pd-code',
      redirectUri: 'https://app.example.test/connect/callback',
      clientId: 'pd-client',
      clientSecret: CLIENT_SECRET,
    });
    expect(tokens.access_token).toBe('pd-at');
    expect(tokens.api_base).toBe('https://acme.pipedrive.com');
    const req = requests[0]!;
    expect(req.url).toBe('https://oauth.example.test/oauth/token');
    expect(req.url).not.toContain(CLIENT_SECRET);
    const headers = new Headers(req.init?.headers);
    const expectedBasic = `Basic ${Buffer.from(`pd-client:${CLIENT_SECRET}`, 'utf8').toString('base64')}`;
    expect(headers.get('authorization')).toBe(expectedBasic);
    const fields = formFields(req.init);
    expect(fields.get('grant_type')).toBe('authorization_code');
    expect(fields.get('code')).toBe('pd-code');
    expect(fields.get('redirect_uri')).toBe('https://app.example.test/connect/callback');
    expect(fields.get('client_secret')).toBeNull();
    expect(fields.get('client_id')).toBeNull();
  });

  it('pipedrive refresh uses Basic auth with grant_type refresh_token', async () => {
    const provider = createPipedriveProvider({ allowInsecure: true });
    const { fetchImpl, requests } = fakeFetch(() =>
      jsonResponse(200, {
        success: true,
        data: { access_token: 'pd-at-2', refresh_token: null, expires_in: 3600, api_domain: 'https://acme.pipedrive.com' },
      }),
    );
    const tokens = await provider.refresh(fetchImpl, {
      refreshToken: 'pd-rt',
      clientId: 'pd-client',
      clientSecret: CLIENT_SECRET,
      apiBase: 'https://acme.pipedrive.com',
    });
    expect(tokens.access_token).toBe('pd-at-2');
    // A refresh response without a new refresh token keeps the old one null
    // here; the worker keeps the stored sealed value in that case.
    expect(tokens.refresh_token).toBeNull();
    const req = requests[0]!;
    expect(req.url).not.toContain(CLIENT_SECRET);
    const headers = new Headers(req.init?.headers);
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from(`pd-client:${CLIENT_SECRET}`, 'utf8').toString('base64')}`,
    );
    const fields = formFields(req.init);
    expect(fields.get('grant_type')).toBe('refresh_token');
    expect(fields.get('refresh_token')).toBe('pd-rt');
    expect(fields.get('client_secret')).toBeNull();
  });
});

// ------------------------------------------------------- Pipedrive api_domain

describe('pipedrive api_domain validation', () => {
  const cases: Array<{ input: string | null; expected: string | null; insecure?: boolean }> = [
    { input: 'https://acme.pipedrive.com', expected: 'https://acme.pipedrive.com' },
    { input: 'https://acme.pipedrive.com/', expected: 'https://acme.pipedrive.com' },
    { input: 'https://acme.pipedrive.com/some/path', expected: 'https://acme.pipedrive.com' },
    { input: 'http://acme.pipedrive.com', expected: null },
    { input: 'https://pipedrive.com', expected: null },
    { input: 'https://evil.example.test', expected: null },
    { input: 'https://acme.pipedrive.com.evil.example.test', expected: null },
    { input: 'https://user:pass@acme.pipedrive.com', expected: 'https://acme.pipedrive.com' },
    { input: 'not a url', expected: null },
    { input: '', expected: null },
    { input: null, expected: null },
    { input: 'http://127.0.0.1:54321', expected: 'http://127.0.0.1:54321', insecure: true },
    { input: 'https://acme.pipedrive.com', expected: 'https://acme.pipedrive.com', insecure: true },
  ];

  it.each(cases)('pipedriveApiBase(%j) -> %j', async ({ input, expected, insecure }) => {
    const { pipedriveApiBase } = await import('../src/connectors/pipedrive.ts');
    if (expected === null) {
      expect(() => pipedriveApiBase(input, insecure === true)).toThrow(ConnectorError);
      try {
        pipedriveApiBase(input, insecure === true);
      } catch (error) {
        expect((error as ConnectorError).kind).toBe('invalid_api_domain');
      }
    } else {
      expect(pipedriveApiBase(input, insecure === true)).toBe(expected);
    }
  });
});

// ------------------------------------------------------------- export CSV

const HUBSPOT_ROWS: Record<string, ApiRow[]> = {
  contacts: [
    {
      id: '5001',
      properties: {
        firstname: 'Ada',
        lastname: 'Lovelace',
        email: 'Ada@Example.com',
        phone: '+1 555 0100',
        mobilephone: '',
        jobtitle: 'Mathematician',
        company: 'Analytical Engines',
        lifecyclestage: 'customer',
        hs_lead_status: 'Open',
        hs_analytics_source: 'Organic Search',
        hs_analytics_source_data_1: 'google',
        createdate: '1735689600000',
        hs_lastmodifieddate: '1767225600000',
        hubspot_owner_id: '7',
      },
    },
  ],
  companies: [
    {
      id: '6001',
      properties: {
        name: 'Analytical Engines',
        domain: 'Analytical-Engines.Example.com',
        phone: '+1 555 0200',
        industry: 'Software',
        city: 'London',
        numberofemployees: '42',
        annualrevenue: '1200000',
        createdate: '1735689600000',
        hs_lastmodifieddate: '1767225600000',
        hubspot_owner_id: '7',
        description: 'Synthetic company for connector tests.',
      },
    },
  ],
  deals: [
    {
      id: '7001',
      properties: {
        dealname: 'Engine Renewal',
        dealstage: 'closedwon',
        pipeline: 'default',
        amount: '15000.50',
        deal_currency_code: 'USD',
        closedate: '2026-12-01',
        createdate: '1735689600000',
        hubspot_owner_id: '7',
        description: 'Synthetic deal for connector tests.',
      },
    },
  ],
};

const PIPEDRIVE_ROWS: Record<string, ApiRow[]> = {
  persons: [
    {
      id: 501,
      name: 'Avery Sample',
      first_name: 'Avery',
      last_name: 'Sample',
      email: [{ value: 'avery@example.com', primary: true, label: 'work' }],
      phone: [{ value: '+1 555 0300', primary: true, label: 'work' }],
      owner_id: 9,
      add_time: '2025-01-14 09:12:00',
      update_time: '2025-06-01 10:00:00',
      org_id: 601,
      label: 'Customer',
    },
  ],
  organizations: [
    {
      id: 601,
      name: 'Analytical Engines',
      owner_id: 9,
      add_time: '2025-01-14 09:12:00',
      update_time: '2025-06-01 10:00:00',
      address: '1 Example Street',
      phone: [{ value: '+1 555 0400', primary: true, label: 'work' }],
    },
  ],
  deals: [
    {
      id: 701,
      title: 'Engine Renewal',
      value: 15000.5,
      currency: 'USD',
      stage_id: 2,
      expected_close_date: '2026-12-01',
      person_id: 501,
      org_id: 601,
      owner_id: 9,
      add_time: '2025-01-14 09:12:00',
      update_time: '2025-06-01 10:00:00',
      status: 'open',
      probability: 60,
    },
  ],
};

const PIPEDRIVE_LOOKUPS = {
  persons: new Map([['501', 'Avery Sample']]),
  organizations: new Map([['601', 'Analytical Engines']]),
  stages: new Map([['2', 'qualifiedtobuy']]),
};

interface ExpectedTable {
  detected_source: { system: string; object: string; confidence: number };
  target_type: string;
  key: string[];
}

function expectedTable(fixture: 'f14' | 'f15', table: string): ExpectedTable {
  const file = fixture === 'f14' ? 'f14_expected.json' : 'f15_expected.json';
  const doc = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as {
    tables: Record<string, ExpectedTable>;
  };
  const key = `${fixture === 'f14' ? 'f14_hubspot' : 'f15_pipedrive'}_${table}`;
  const found = doc.tables[key];
  if (found === undefined) throw new Error(`no expected entry ${key}`);
  return found;
}

async function profileCsv(csv: string, filename: string) {
  const parsed = await parseArtifact({
    bytes: new TextEncoder().encode(csv),
    filename,
    limits: LIMITS,
  });
  const profile = await profileArtifact(parsed);
  return { parsed, profile };
}

describe('toExportCsv', () => {
  const cases: Array<{
    provider: 'hubspot' | 'pipedrive';
    table: string;
    fixture: string;
    rows: ApiRow[];
    lookups?: ExportLookups;
  }> = [
    { provider: 'hubspot', table: 'contacts', fixture: 'f14_hubspot_contacts.csv', rows: HUBSPOT_ROWS.contacts! },
    { provider: 'hubspot', table: 'companies', fixture: 'f14_hubspot_companies.csv', rows: HUBSPOT_ROWS.companies! },
    { provider: 'hubspot', table: 'deals', fixture: 'f14_hubspot_deals.csv', rows: HUBSPOT_ROWS.deals! },
    {
      provider: 'pipedrive',
      table: 'persons',
      fixture: 'f15_pipedrive_persons.csv',
      rows: PIPEDRIVE_ROWS.persons!,
      lookups: { organizations: PIPEDRIVE_LOOKUPS.organizations },
    },
    {
      provider: 'pipedrive',
      table: 'organizations',
      fixture: 'f15_pipedrive_organizations.csv',
      rows: PIPEDRIVE_ROWS.organizations!,
    },
    {
      provider: 'pipedrive',
      table: 'deals',
      fixture: 'f15_pipedrive_deals.csv',
      rows: PIPEDRIVE_ROWS.deals!,
      lookups: PIPEDRIVE_LOOKUPS,
    },
  ];

  it.each(cases)('$provider $table export uses the fixture header row and detects correctly', async ({
    provider,
    table,
    fixture,
    rows,
    lookups,
  }) => {
    const csv = toExportCsv(provider, table, rows, lookups ?? {});
    const fixtureHeader = readFileSync(join(FIXTURES, fixture), 'utf8').split('\n')[0]!;
    expect(csv.split('\n')[0]).toBe(fixtureHeader);

    const { profile } = await profileCsv(csv, `${provider}-${table}.csv`);
    expect(profile.tables).toHaveLength(1);
    const expected = expectedTable(provider === 'hubspot' ? 'f14' : 'f15', table);
    expect(profile.tables[0]!.detected_source).toEqual(expected.detected_source);

    const ir = proposeMapping({
      artifactId: ARTIFACT_ID,
      profile,
      targetTypes: targetTypes(),
      relationTypeKeys: RELATION_TYPE_KEYS,
    });
    expect(ir, `proposal for ${provider} ${table}`).not.toBeNull();
    expect(ir!.target_type).toBe(expected.target_type);
    expect(ir!.key).toEqual(expected.key);
    expect(ir!.relationships).toEqual([]);
  });

  it('maps preset fields the same way the fixture presets do', async () => {
    const hubspotDeals = toExportCsv('hubspot', 'deals', HUBSPOT_ROWS.deals!);
    const { profile: dealProfile } = await profileCsv(hubspotDeals, 'hubspot-deals.csv');
    const dealIr = proposeMapping({
      artifactId: ARTIFACT_ID,
      profile: dealProfile,
      targetTypes: targetTypes(),
      relationTypeKeys: RELATION_TYPE_KEYS,
    })!;
    expect(dealIr.fields).toContainEqual({
      source: 'Amount',
      target: 'amount_minor',
      transform: 'parse_decimal_minor_units',
      args: { currency_field: 'Currency' },
    });
    expect(dealIr.fields).toContainEqual({ source: 'Currency', target: 'currency', transform: 'identity' });
    expect(dealIr.fields).toContainEqual({ source: 'Close Date', target: 'expected_close', transform: 'parse_iso_date' });

    const pipedriveDeals = toExportCsv('pipedrive', 'deals', PIPEDRIVE_ROWS.deals!, PIPEDRIVE_LOOKUPS);
    const { profile: pdProfile } = await profileCsv(pipedriveDeals, 'pipedrive-deals.csv');
    const pdIr = proposeMapping({
      artifactId: ARTIFACT_ID,
      profile: pdProfile,
      targetTypes: targetTypes(),
      relationTypeKeys: RELATION_TYPE_KEYS,
    })!;
    expect(pdIr.fields).toContainEqual({
      source: 'Deal - Value',
      target: 'amount_minor',
      transform: 'parse_decimal_minor_units',
      args: { currency_field: 'Deal - Currency' },
    });
    expect(pdIr.fields).toContainEqual({ source: 'Deal - Stage', target: 'stage', transform: 'identity' });
  });

  it('resolves pipedrive person, organization and stage names in deal rows', async () => {
    const csv = toExportCsv('pipedrive', 'deals', PIPEDRIVE_ROWS.deals!, PIPEDRIVE_LOOKUPS);
    const lines = csv.trimEnd().split('\n');
    const cells = lines[1]!.split(',');
    const stageIdx = lines[0]!.split(',').indexOf('Deal - Stage');
    const personIdx = lines[0]!.split(',').indexOf('Deal - Person');
    const orgIdx = lines[0]!.split(',').indexOf('Deal - Organization');
    expect(cells[stageIdx]).toBe('qualifiedtobuy');
    expect(cells[personIdx]).toBe('Avery Sample');
    expect(cells[orgIdx]).toBe('Analytical Engines');
  });

  it('quotes commas, quotes and newlines so the parser round-trips them', async () => {
    const tricky = 'Director, "Sales"\nEMEA';
    const csv = toExportCsv('hubspot', 'contacts', [
      {
        id: '5002',
        properties: {
          firstname: 'Grace',
          lastname: 'Hopper',
          email: 'grace@example.com',
          jobtitle: tricky,
          createdate: '1735689600000',
        },
      },
    ]);
    expect(csv).toContain('"Director, ""Sales""\nEMEA"');
    const { parsed } = await profileCsv(csv, 'tricky.csv');
    const table = parsed.tables[0]!;
    const rows: SourceRow[] = [];
    for await (const row of table.rows) rows.push(row);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.values['Job Title']).toBe(tricky);
  });

  it('writes an empty table as a header-only file', () => {
    const csv = toExportCsv('hubspot', 'contacts', []);
    const lines = csv.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Record ID');
  });
});

// ------------------------------------------------------------------- paging

describe('listTable paging', () => {
  it('hubspot follows paging.next.after until it is absent', async () => {
    const provider = createHubSpotProvider({
      endpoints: { apiBaseUrl: 'https://api.example.test' },
    });
    const { fetchImpl, requests } = fakeFetch((req) => {
      const url = new URL(req.url);
      const after = url.searchParams.get('after');
      if (after === null) {
        return jsonResponse(200, {
          results: [{ id: '1', properties: { firstname: 'A' } }],
          paging: { next: { after: 'cursor-2' } },
        });
      }
      return jsonResponse(200, { results: [{ id: '2', properties: { firstname: 'B' } }] });
    });
    const rows = await collect(
      provider.listTable({ fetch: fetchImpl, accessToken: 'tok', apiBase: 'https://api.example.test' }, 'contacts'),
    );
    expect(rows.map((r) => r.id)).toEqual(['1', '2']);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toContain('/crm/v3/objects/contacts');
    expect(requests[0]!.url).toContain('limit=100');
    expect(requests[1]!.url).toContain('after=cursor-2');
    const headers = new Headers(requests[0]!.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer tok');
  });

  it('pipedrive follows next_start until more_items_in_collection is false', async () => {
    const provider = createPipedriveProvider({ allowInsecure: true });
    const { fetchImpl, requests } = fakeFetch((req) => {
      const url = new URL(req.url);
      const start = url.searchParams.get('start');
      if (start === '0') {
        return jsonResponse(200, {
          success: true,
          data: [{ id: 1, name: 'A' }],
          additional_data: { pagination: { more_items_in_collection: true, next_start: 1 } },
        });
      }
      return jsonResponse(200, {
        success: true,
        data: [{ id: 2, name: 'B' }],
        additional_data: { pagination: { more_items_in_collection: false } },
      });
    });
    const rows = await collect(
      provider.listTable(
        { fetch: fetchImpl, accessToken: 'tok', apiBase: 'https://acme.pipedrive.com' },
        'persons',
      ),
    );
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url).toContain('start=1');
    expect(requests[0]!.url).toContain('/api/v1/persons');
  });

  it('pipedrive listTable rejects an api_base that fails validation', async () => {
    const provider = createPipedriveProvider();
    const { fetchImpl, requests } = fakeFetch(() => jsonResponse(200, { success: true, data: [] }));
    const iter = provider.listTable(
      { fetch: fetchImpl, accessToken: 'tok', apiBase: 'https://evil.example.test' },
      'persons',
    );
    await expect(collect(iter)).rejects.toMatchObject({ kind: 'invalid_api_domain' });
    expect(requests).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ errors

describe('provider HTTP errors', () => {
  it('surfaces 429 with retryAfterSecs', async () => {
    const provider = getProvider('hubspot');
    const { fetchImpl } = fakeFetch(() => jsonResponse(429, { error: 'slow down' }, { 'retry-after': '7' }));
    const iter = provider.listTable(
      { fetch: fetchImpl, accessToken: 'tok', apiBase: 'https://api.example.test' },
      'contacts',
    );
    await expect(collect(iter)).rejects.toMatchObject({
      name: 'ConnectorError',
      kind: 'rate_limited',
      status: 429,
      retryAfterSecs: 7,
    });
  });

  it('surfaces 401 as unauthorized', async () => {
    const provider = getProvider('pipedrive');
    const insecure = createPipedriveProvider({ allowInsecure: true });
    void provider;
    const { fetchImpl } = fakeFetch(() => jsonResponse(401, { error: 'unauthorized' }));
    const iter = insecure.listTable(
      { fetch: fetchImpl, accessToken: 'tok', apiBase: 'https://acme.pipedrive.com' },
      'persons',
    );
    await expect(collect(iter)).rejects.toMatchObject({ kind: 'unauthorized', status: 401 });
  });

  it('surfaces 5xx as server_error and fetch failure as network', async () => {
    const provider = getProvider('hubspot');
    const { fetchImpl: f500 } = fakeFetch(() => jsonResponse(503, {}));
    await expect(
      collect(provider.listTable({ fetch: f500, accessToken: 't', apiBase: 'https://x.test' }, 'contacts')),
    ).rejects.toMatchObject({ kind: 'server_error', status: 503 });

    const { fetchImpl: fNet } = fakeFetch(() => {
      throw new Error('socket hangup');
    });
    await expect(
      collect(provider.listTable({ fetch: fNet, accessToken: 't', apiBase: 'https://x.test' }, 'contacts')),
    ).rejects.toMatchObject({ kind: 'network' });
  });

  it('never puts the response body into the error', async () => {
    const provider = getProvider('hubspot');
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse(400, { message: 'secret-detail-xyz', category: 'VALIDATION_ERROR' }),
    );
    try {
      await collect(provider.listTable({ fetch: fetchImpl, accessToken: 't', apiBase: 'https://x.test' }, 'contacts'));
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConnectorError);
      expect((error as Error).message).not.toContain('secret-detail-xyz');
    }
  });
});

// ------------------------------------------------------------ env config

describe('providerConfigFromEnv', () => {
  it('marks providers unconfigured without client id and secret', () => {
    const config = providerConfigFromEnv({});
    expect(config.allowInsecure).toBe(false);
    expect(config.providers.hubspot.configured).toBe(false);
    expect(config.providers.pipedrive.configured).toBe(false);
    expect(config.providers.hubspot.definition.endpoints.authUrl).toBe('https://app.hubspot.com/oauth/authorize');
    expect(config.providers.pipedrive.definition.endpoints.authUrl).toBe('https://oauth.pipedrive.com/oauth/authorize');
    expect(config.providers.hubspot.redirectUrl).toBeNull();
  });

  it('reads client credentials, redirect URL and marks configured', () => {
    const config = providerConfigFromEnv({
      HUBSPOT_CLIENT_ID: 'hs-id',
      HUBSPOT_CLIENT_SECRET: 'hs-secret',
      PIPEDRIVE_CLIENT_ID: 'pd-id',
      WEB_PUBLIC_URL: 'https://app.example.test',
    });
    expect(config.providers.hubspot.configured).toBe(true);
    expect(config.providers.hubspot.clientId).toBe('hs-id');
    expect(config.providers.pipedrive.configured).toBe(false);
    expect(config.providers.hubspot.redirectUrl).toBe('https://app.example.test/connect/callback');
    expect(config.providers.pipedrive.redirectUrl).toBe('https://app.example.test/connect/callback');
  });

  it('honors URL overrides only with CONNECTOR_ALLOW_INSECURE=1', () => {
    const env = {
      CONNECTOR_ALLOW_INSECURE: '1',
      HUBSPOT_AUTH_URL: 'http://127.0.0.1:9/auth',
      HUBSPOT_TOKEN_URL: 'http://127.0.0.1:9/token',
      HUBSPOT_API_BASE: 'http://127.0.0.1:9',
      PIPEDRIVE_TOKEN_URL: 'http://127.0.0.1:9/oauth/token',
    };
    const open = providerConfigFromEnv(env);
    expect(open.allowInsecure).toBe(true);
    expect(open.providers.hubspot.definition.endpoints.authUrl).toBe('http://127.0.0.1:9/auth');
    expect(open.providers.hubspot.definition.endpoints.apiBaseUrl).toBe('http://127.0.0.1:9');
    expect(open.providers.pipedrive.definition.endpoints.tokenUrl).toBe('http://127.0.0.1:9/oauth/token');

    const closed = providerConfigFromEnv({ ...env, CONNECTOR_ALLOW_INSECURE: '0' });
    expect(closed.allowInsecure).toBe(false);
    expect(closed.providers.hubspot.definition.endpoints.authUrl).toBe('https://app.hubspot.com/oauth/authorize');
    expect(closed.providers.hubspot.definition.endpoints.apiBaseUrl).toBeNull();
    expect(closed.providers.pipedrive.definition.endpoints.tokenUrl).toBe('https://oauth.pipedrive.com/oauth/token');
  });

  it('prefers CONNECTOR_REDIRECT_URL over WEB_PUBLIC_URL', () => {
    const config = providerConfigFromEnv({
      CONNECTOR_REDIRECT_URL: 'https://custom.example.test/back',
      WEB_PUBLIC_URL: 'https://app.example.test',
    });
    expect(config.providers.hubspot.redirectUrl).toBe('https://custom.example.test/back');
  });
});

describe('getProvider', () => {
  it('returns fresh definitions per call and rejects unknown ids', () => {
    const a = getProvider('hubspot');
    const b = getProvider('hubspot');
    expect(a).not.toBe(b);
    expect(a.id).toBe('hubspot');
    expect(getProvider('pipedrive').id).toBe('pipedrive');
    expect(() => getProvider('salesforce')).toThrow();
  });
});
