import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// Mock HubSpot and Pipedrive servers for connector tests (CONTRACTS m11c
// section 3). One node:http server answers both providers' OAuth and data
// endpoints with deterministic synthetic rows. It never sees or stores real
// credentials: the client id and secret in tests are fake strings.

export type MockBehavior = 'ok' | 'unauthorized' | 'rate_limited' | 'server_error' | 'slow';

export interface MockProviderOptions {
  /** Rows per table. A number sets every table; a map sets them individually. Default 150. */
  rowsPerTable?: number | Partial<Record<string, number>>;
  /** Delay applied to every response in 'slow' mode. Default 250 ms. */
  slowMs?: number;
}

export interface MockProviderRequest {
  method: string;
  path: string;
}

export interface MockProvider {
  /** Base URL with no trailing slash, e.g. http://127.0.0.1:54321. */
  baseUrl: string;
  port: number;
  /** Every request path seen, in order. Bodies and headers are never recorded. */
  requests: MockProviderRequest[];
  /** How many token endpoint calls were made. */
  tokenCalls: number;
  setBehavior(behavior: MockBehavior): void;
  setRows(table: string, count: number): void;
  close(): Promise<void>;
}

const PAGE_SIZE = 100;
const DEFAULT_ROWS = 150;

const FIRST_NAMES = ['Avery', 'Blake', 'Casey', 'Devon', 'Emery', 'Finley', 'Gray', 'Harper'];
const LAST_NAMES = ['Sample', 'Example', 'Fixture', 'Placeholder', 'Testerson'];
const STAGES = ['appointmentscheduled', 'qualifiedtobuy', 'presentationscheduled', 'decisionmakerboughtin'];
const PIPEDRIVE_STAGES = [
  { id: 1, name: 'appointmentscheduled' },
  { id: 2, name: 'qualifiedtobuy' },
  { id: 3, name: 'presentationscheduled' },
  { id: 4, name: 'closedwon' },
];

function pick<T>(list: readonly T[], index: number): T {
  return list[index % list.length]!;
}

function personName(index: number): { first: string; last: string; full: string } {
  const first = pick(FIRST_NAMES, index);
  const last = pick(LAST_NAMES, index * 3 + 1);
  return { first, last, full: `${first} ${last}` };
}

function hubspotRows(table: string, index: number): Record<string, unknown> {
  const { first, last } = personName(index);
  const id = String(1000 + index);
  const created = String(Date.UTC(2025, 0, 1 + (index % 28)));
  const modified = String(Date.UTC(2025, 5, 1 + (index % 27)));
  switch (table) {
    case 'contacts':
      return {
        id,
        properties: {
          firstname: first,
          lastname: last,
          email: `${first.toLowerCase()}.${last.toLowerCase()}${index}@example.test`,
          phone: `+1-555-010${String(index % 100).padStart(2, '0')}`,
          mobilephone: `+1-555-020${String(index % 100).padStart(2, '0')}`,
          jobtitle: pick(['Manager', 'Director', 'Analyst', 'Coordinator'], index),
          company: `Example Company ${index % 7}`,
          lifecyclestage: pick(['lead', 'marketingqualifiedlead', 'customer'], index),
          hs_lead_status: pick(['NEW', 'OPEN', 'IN_PROGRESS'], index),
          hs_analytics_source: pick(['ORGANIC_SEARCH', 'PAID_SEARCH', 'REFERRALS'], index),
          hs_analytics_source_data_1: pick(['google', 'bing', 'partner'], index),
          createdate: created,
          hs_lastmodifieddate: modified,
          hubspot_owner_id: '101',
        },
      };
    case 'companies':
      return {
        id,
        properties: {
          name: `Example Company ${index}`,
          domain: `company${index}.example.test`,
          phone: `+1-555-030${String(index % 100).padStart(2, '0')}`,
          industry: pick(['Software', 'Retail', 'Services', 'Manufacturing'], index),
          city: pick(['Springfield', 'Riverton', 'Lakeview'], index),
          numberofemployees: String(10 + (index % 500)),
          annualrevenue: String(100000 + index * 1000),
          createdate: created,
          hs_lastmodifieddate: modified,
          hubspot_owner_id: '101',
          description: `Synthetic company ${index} for connector tests.`,
        },
      };
    case 'deals':
      return {
        id,
        properties: {
          dealname: `Example Deal ${index}`,
          dealstage: pick(STAGES, index),
          pipeline: 'default',
          amount: `${1000 + index * 250}.50`,
          deal_currency_code: 'USD',
          closedate: `2026-0${(index % 9) + 1}-15`,
          createdate: created,
          hubspot_owner_id: '101',
          description: `Synthetic deal ${index} for connector tests.`,
        },
      };
    default:
      return { id, properties: {} };
  }
}

function pipedriveRows(table: string, index: number): Record<string, unknown> {
  const { first, last, full } = personName(index);
  const id = 2000 + index;
  const addTime = `2025-01-${String((index % 27) + 1).padStart(2, '0')} 09:${String(index % 60).padStart(2, '0')}:00`;
  const updateTime = `2025-06-${String((index % 27) + 1).padStart(2, '0')} 14:${String(index % 60).padStart(2, '0')}:00`;
  switch (table) {
    case 'persons':
      return {
        id,
        name: full,
        first_name: first,
        last_name: last,
        email: [{ value: `${first.toLowerCase()}.${last.toLowerCase()}${index}@example.test`, primary: true, label: 'work' }],
        phone: [{ value: `+1-555-040${String(index % 100).padStart(2, '0')}`, primary: true, label: 'work' }],
        owner_id: 1,
        add_time: addTime,
        update_time: updateTime,
        org_id: 2000 + (index % 20),
        label: pick(['Customer', 'Partner', 'Lead'], index),
      };
    case 'organizations':
      return {
        id,
        name: `Example Org ${index}`,
        people_count: 3 + (index % 40),
        owner_id: 1,
        add_time: addTime,
        update_time: updateTime,
        address: `${index} Example Street`,
        city: pick(['Springfield', 'Riverton', 'Lakeview'], index),
        country: 'US',
        phone: [{ value: `+1-555-050${String(index % 100).padStart(2, '0')}`, primary: true, label: 'work' }],
      };
    case 'deals':
      return {
        id,
        title: `Example Deal ${index}`,
        value: 1000 + index * 250 + 0.5,
        currency: 'USD',
        stage_id: 1 + (index % PIPEDRIVE_STAGES.length),
        expected_close_date: `2026-0${(index % 9) + 1}-15`,
        person_id: 2000 + (index % DEFAULT_ROWS),
        org_id: 2000 + (index % 20),
        owner_id: 1,
        add_time: addTime,
        update_time: updateTime,
        status: pick(['open', 'won', 'lost'], index),
        probability: 10 + (index % 90),
      };
    default:
      return { id };
  }
}

function rowsFor(table: string, count: number): Record<string, unknown>[] {
  const make = table.startsWith('pipedrive:') ? pipedriveRows : hubspotRows;
  const key = table.startsWith('pipedrive:') ? table.slice('pipedrive:'.length) : table;
  return Array.from({ length: count }, (_, i) => make(key, i));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(payload);
}

export async function startMockProvider(options: MockProviderOptions = {}): Promise<MockProvider> {
  let behavior: MockBehavior = 'ok';
  const rowCounts = new Map<string, number>();
  const setCount = (table: string, count: number): void => {
    rowCounts.set(table, count);
  };
  if (typeof options.rowsPerTable === 'number') {
    for (const table of ['contacts', 'companies', 'deals', 'persons', 'organizations', 'stages']) {
      setCount(table, options.rowsPerTable);
    }
  } else if (options.rowsPerTable !== undefined) {
    for (const [table, count] of Object.entries(options.rowsPerTable)) {
      if (count !== undefined) setCount(table, count);
    }
  }
  // Pipedrive lookups use a 'pipedrive:' prefix internally; row counts set by
  // options or setRows use the bare table name, so check both keys.
  const countFor = (table: string): number => {
    const bare = table.startsWith('pipedrive:') ? table.slice('pipedrive:'.length) : table;
    return rowCounts.get(table) ?? rowCounts.get(bare) ?? DEFAULT_ROWS;
  };
  const requests: MockProviderRequest[] = [];
  let tokenCalls = 0;
  let accessCounter = 0;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://mock.local');
      const path = url.pathname;
      requests.push({ method: req.method ?? 'GET', path });

      if (behavior === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, options.slowMs ?? 250));
      }

      const fail = (): boolean => {
        if (behavior === 'unauthorized') {
          sendJson(res, 401, { error: 'unauthorized', message: 'mock unauthorized' });
          return true;
        }
        if (behavior === 'rate_limited') {
          sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': '1' });
          return true;
        }
        if (behavior === 'server_error') {
          sendJson(res, 500, { error: 'server_error' });
          return true;
        }
        return false;
      };

      // ---- OAuth token endpoints ----
      if (req.method === 'POST' && (path === '/oauth/v1/token' || path === '/oauth/token')) {
        if (fail()) return;
        const body = await readBody(req);
        const fields = new URLSearchParams(body);
        const grantType = fields.get('grant_type');
        if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
          sendJson(res, 400, { error: 'unsupported_grant_type' });
          return;
        }
        tokenCalls += 1;
        accessCounter += 1;
        const isPipedrive = path === '/oauth/token';
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        if (isPipedrive) {
          sendJson(res, 200, {
            success: true,
            data: {
              access_token: `mock-pd-access-${accessCounter}`,
              refresh_token: `mock-pd-refresh-${accessCounter}`,
              expires_in: 3600,
              token_type: 'bearer',
              api_domain: base,
            },
          });
        } else {
          sendJson(res, 200, {
            access_token: `mock-hs-access-${accessCounter}`,
            refresh_token: `mock-hs-refresh-${accessCounter}`,
            expires_in: 3600,
            token_type: 'bearer',
          });
        }
        return;
      }

      // ---- Revoke endpoints (best effort; always succeed) ----
      if (req.method === 'DELETE' && (path === '/oauth/token' || path.startsWith('/oauth/v1/refresh-tokens/'))) {
        sendJson(res, 200, { success: true });
        return;
      }

      // ---- Data endpoints require a bearer token ----
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ')) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      if (fail()) return;

      // ---- HubSpot CRM v3 objects ----
      const hsMatch = path.match(/^\/crm\/v3\/objects\/(contacts|companies|deals)$/);
      if (req.method === 'GET' && hsMatch !== null) {
        const table = hsMatch[1]!;
        const limit = Number.parseInt(url.searchParams.get('limit') ?? String(PAGE_SIZE), 10);
        const after = url.searchParams.get('after');
        const start = after === null ? 0 : Number.parseInt(after.replace('cursor', ''), 10) || 0;
        const total = countFor(table);
        const page = rowsFor(table, total).slice(start, start + limit);
        const nextStart = start + page.length;
        const body: Record<string, unknown> = { results: page };
        if (nextStart < total) {
          body.paging = { next: { after: `cursor${nextStart}` } };
        }
        sendJson(res, 200, body);
        return;
      }

      // ---- Pipedrive API v1 ----
      const pdMatch = path.match(/^\/api\/v1\/(persons|organizations|deals|stages)$/);
      if (req.method === 'GET' && pdMatch !== null) {
        const table = pdMatch[1]!;
        const start = Number.parseInt(url.searchParams.get('start') ?? '0', 10);
        const limit = Number.parseInt(url.searchParams.get('limit') ?? String(PAGE_SIZE), 10);
        const total = table === 'stages' ? PIPEDRIVE_STAGES.length : countFor(`pipedrive:${table}`);
        const all = table === 'stages' ? PIPEDRIVE_STAGES : rowsFor(`pipedrive:${table}`, total);
        const page = all.slice(start, start + limit);
        const nextStart = start + page.length;
        sendJson(res, 200, {
          success: true,
          data: page,
          additional_data: {
            pagination: {
              start,
              limit,
              more_items_in_collection: nextStart < total,
              ...(nextStart < total ? { next_start: nextStart } : {}),
            },
          },
        });
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'mock_error' });
      else res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    get tokenCalls() {
      return tokenCalls;
    },
    setBehavior(next: MockBehavior) {
      behavior = next;
    },
    setRows(table: string, count: number) {
      setCount(table, count);
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
