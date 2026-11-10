import { http, HttpResponse, type RequestHandler } from 'msw';

// Mock handlers owned by the web-shell lane (M9). Add handlers here, not in handlers.ts.
//
// GET /v1/imports (list) backs the notification bell. The shape matches
// ImportSummary in openapi.json: { id, state, filename, size_bytes, created_at,
// updated_at, rolled_back_at }, newest first, optional limit (max 50).
// `mockImports` is exported so other lanes (webC) can reuse the same seed
// rows after merge.

export type MockImportSummary = {
  id: string;
  state: string;
  filename: string;
  size_bytes: number;
  created_at: string;
  updated_at: string;
  rolled_back_at: string | null;
};

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

export const mockImports: MockImportSummary[] = [
  {
    id: '00000000-0000-4000-8000-00000000b101',
    state: 'IMPORTING',
    filename: 'contacts-october.csv',
    size_bytes: 18_432,
    created_at: iso(4 * 60_000),
    updated_at: iso(30_000),
    rolled_back_at: null,
  },
  {
    id: '00000000-0000-4000-8000-00000000b102',
    state: 'COMPLETE',
    filename: 'companies-q3.csv',
    size_bytes: 9_871,
    created_at: iso(3 * 3_600_000),
    updated_at: iso(3 * 3_600_000 - 12 * 60_000),
    rolled_back_at: null,
  },
  {
    id: '00000000-0000-4000-8000-00000000b103',
    state: 'FAILED',
    filename: 'leads-export.csv',
    size_bytes: 44_210,
    created_at: iso(26 * 3_600_000),
    updated_at: iso(25 * 3_600_000),
    rolled_back_at: null,
  },
];

// Runtime copy so the IMPORTING row can turn COMPLETE during a session. The
// clock starts when the mock module loads, roughly page load.
const runtimeImports: MockImportSummary[] = mockImports.map((row) => ({ ...row }));
const mockClockStart = Date.now();
const IMPORTING_TURNS_COMPLETE_MS = 6_000;

function advanceImporting(row: MockImportSummary): void {
  if (row.state !== 'IMPORTING') return;
  if (Date.now() - mockClockStart >= IMPORTING_TURNS_COMPLETE_MS) {
    row.state = 'COMPLETE';
    row.updated_at = new Date().toISOString();
  }
}

function requestId(): string {
  return crypto.randomUUID();
}

export const shellHandlers: RequestHandler[] = [
  http.get(/\/v1\/imports$/, ({ request }) => {
    if (!request.headers.get('X-Workspace-ID')) {
      return HttpResponse.json(
        { error: { code: 'VALIDATION_ERROR', message: 'Missing X-Workspace-ID header.', request_id: requestId() } },
        { status: 400 },
      );
    }
    for (const row of runtimeImports) advanceImporting(row);
    const url = new URL(request.url);
    const limitParam = Number(url.searchParams.get('limit') ?? '20');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 20;
    const data = [...runtimeImports]
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, limit);
    const id = requestId();
    return HttpResponse.json(
      { data, meta: { request_id: id } },
      { headers: { 'X-Request-ID': id } },
    );
  }),
];
