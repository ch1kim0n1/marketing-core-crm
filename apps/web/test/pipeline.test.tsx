// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PipelineBoard } from '../src/components/PipelineBoard.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };
const PIPELINE_TYPE_ID = '66666666-6666-4666-8666-666666666666';

function idem() {
  return { 'Idempotency-Key': crypto.randomUUID() };
}

function headers(extra: Record<string, string> = {}) {
  return { 'content-type': 'application/json', ...WORKSPACE, ...extra };
}

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

async function apiGet(path: string) {
  const response = await fetch(`${BASE}${path}`, { headers: WORKSPACE });
  return response.json() as Promise<{ data: Record<string, unknown>; meta?: Record<string, unknown> }>;
}

async function apiPost(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

function announcer() {
  return screen.getByTestId('pipeline-announcer');
}

function column(name: string) {
  return screen.getByRole('region', { name: new RegExp(`^${name} stage`) });
}

async function renderBoard() {
  renderWithClient(<PipelineBoard />);
  await screen.findByText('Website redesign');
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

describe('PipelineBoard states', () => {
  it('shows a loading state while data is on its way', () => {
    renderWithClient(<PipelineBoard />);
    expect(screen.getByText('Loading your pipeline…')).toBeInTheDocument();
  });

  it('shows an error state with retry when loading fails', async () => {
    server.use(
      http.get(/\/v1\/object-types$/, () =>
        HttpResponse.json({ error: { code: 'INTERNAL', message: 'Server is down.', request_id: 'r1' } }, { status: 500 }),
      ),
    );
    renderWithClient(<PipelineBoard />);
    expect(await screen.findByText('We could not load your pipeline.')).toBeInTheDocument();
    expect(screen.getByText('Server is down.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('renders the seeded pipeline board with deals in their stages', async () => {
    await renderBoard();
    expect(screen.getByText('Sales')).toBeInTheDocument();
    expect(column('New')).toBeInTheDocument();
    expect(column('Qualified')).toBeInTheDocument();
    expect(column('Proposal')).toBeInTheDocument();
    expect(column('Won')).toBeInTheDocument();
    expect(column('Lost')).toBeInTheDocument();
    expect(screen.getByText('Retainer Q1')).toBeInTheDocument();
    expect(screen.getByText('Trade show booth')).toBeInTheDocument();
    // The lost column mixes USD and EUR, so no single total is shown.
    expect(column('Lost')).toHaveTextContent('Mixed currencies');
    // The won column is all USD, so a total appears.
    expect(column('Won')).toHaveTextContent('$4,200.00');
  });

  it('lists deals when the List view is chosen', async () => {
    await renderBoard();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    const table = await screen.findByRole('table');
    expect(table).toHaveTextContent('Website redesign');
    expect(screen.getByLabelText('Stage for Website redesign')).toHaveValue('new');
  });

  it('defaults to the list view on narrow screens', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(max-width: 699px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      await renderBoard();
      expect(await screen.findByRole('table')).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: /^New stage/ })).not.toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('PipelineBoard empty state', () => {
  const created: Record<string, unknown>[] = [];

  function emptyWorld() {
    created.length = 0;
    server.use(
      http.get(/\/v1\/objects$/, ({ request }) => {
        const typeId = new URL(request.url).searchParams.get('type_id');
        const rows = typeId === PIPELINE_TYPE_ID ? created : [];
        return HttpResponse.json({ data: rows, meta: { request_id: 'test-empty', next_cursor: null } });
      }),
      http.post(/\/v1\/crm\/pipelines$/, async ({ request }) => {
        const body = (await request.json()) as {
          name: string;
          stages: { key: string; name: string; position: number }[];
        };
        const record = {
          id: crypto.randomUUID(),
          type_id: PIPELINE_TYPE_ID,
          data: { name: body.name, stages: [...body.stages].sort((a, b) => a.position - b.position) },
          version: 1,
          source_ref: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        created.push(record);
        return HttpResponse.json({
          data: { id: record.id, name: body.name, stages: record.data.stages },
          meta: { request_id: 'test-empty' },
        });
      }),
    );
  }

  it('shows the empty state and creates a pipeline from the form', async () => {
    emptyWorld();
    renderWithClient(<PipelineBoard />);
    expect(await screen.findByText('No pipeline yet')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Pipeline name/i), { target: { value: 'Partner pipeline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create pipeline' }));
    expect(await screen.findByText('Partner pipeline')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /^New stage/ })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /^Won stage/ })).toBeInTheDocument();
  });

  it('creates the Sales starter pipeline in one click', async () => {
    emptyWorld();
    renderWithClient(<PipelineBoard />);
    await screen.findByText('No pipeline yet');
    fireEvent.click(screen.getByRole('button', { name: 'Use the Sales starter' }));
    expect(await screen.findByText('Sales')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /^Proposal stage/ })).toBeInTheDocument();
  });
});

describe('PipelineBoard moves', () => {
  it('moves a deal with the keyboard and announces every step', async () => {
    await renderBoard();
    const card = screen.getByRole('button', { name: /Website redesign/ });
    card.focus();
    fireEvent.keyDown(card, { key: ' ' });
    await waitFor(() =>
      expect(announcer()).toHaveTextContent('Picked up Website redesign. Current stage New'),
    );
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    await waitFor(() => expect(announcer()).toHaveTextContent('Target stage Qualified.'));
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    await waitFor(() => expect(announcer()).toHaveTextContent('Target stage Proposal.'));
    fireEvent.keyDown(card, { key: ' ' });
    await waitFor(() => expect(announcer()).toHaveTextContent('Moved Website redesign to Proposal.'));
    await waitFor(() =>
      expect(column('Proposal')).toHaveTextContent('Website redesign'),
    );
    expect(column('New')).not.toHaveTextContent('Website redesign');
  });

  it('cancels a keyboard move with Escape', async () => {
    await renderBoard();
    const card = screen.getByRole('button', { name: /SEO audit/ });
    card.focus();
    fireEvent.keyDown(card, { key: ' ' });
    await waitFor(() => expect(announcer()).toHaveTextContent('Picked up SEO audit.'));
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: 'Escape' });
    await waitFor(() => expect(announcer()).toHaveTextContent('Move cancelled.'));
    expect(column('Qualified')).toHaveTextContent('SEO audit');
    expect(column('Proposal')).not.toHaveTextContent('SEO audit');
  });

  it('rolls back the optimistic move when the request fails', async () => {
    server.use(
      http.post(/\/v1\/crm\/deals\/[^/]+\/transition$/, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'The move failed.', request_id: 'r-err' } },
          { status: 500 },
        ),
      ),
    );
    await renderBoard();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    const select = await screen.findByLabelText('Stage for SEO audit');
    fireEvent.change(select, { target: { value: 'won' } });
    expect(await screen.findByText(/SEO audit could not be moved/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Stage for SEO audit')).toHaveValue('qualified'));
  });

  it('shows the conflict banner on 409 and reapplies with the fresh version', async () => {
    await renderBoard();
    // Someone else moves Retainer Q1 to Proposal first (version 1 -> 2).
    const other = await apiPost('/v1/crm/deals/seed-deal-02/transition', {
      to_stage: 'proposal',
      expected_version: 1,
    });
    expect(other.status).toBe(200);

    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    const select = await screen.findByLabelText('Stage for Retainer Q1');
    fireEvent.change(select, { target: { value: 'won' } });

    expect(await screen.findByText('Someone else changed this deal.')).toBeInTheDocument();
    expect(screen.getByText(/now in Proposal/)).toBeInTheDocument();
    // The board shows the server truth, not the failed optimistic stage.
    await waitFor(() => expect(screen.getByLabelText('Stage for Retainer Q1')).toHaveValue('proposal'));

    fireEvent.click(screen.getByRole('button', { name: 'Reapply my move' }));
    await waitFor(() => expect(screen.getByLabelText('Stage for Retainer Q1')).toHaveValue('won'));
    await waitFor(() =>
      expect(screen.queryByText('Someone else changed this deal.')).not.toBeInTheDocument(),
    );
  });
});

describe('CRM mock contract', () => {
  it('returns 409 VERSION_CONFLICT with the current object on a stale version', async () => {
    const response = await apiPost('/v1/crm/deals/seed-deal-01/transition', {
      to_stage: 'qualified',
      expected_version: 99,
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: { code: string; details?: { path: string; current?: { id: string; version: number; data: Record<string, unknown> } }[] };
    };
    expect(body.error.code).toBe('VERSION_CONFLICT');
    const current = body.error.details?.find((item) => item.current)?.current;
    expect(current?.id).toBe('seed-deal-01');
    expect(current?.version).toBe(1);
    expect(current?.data.stage).toBe('new');
  });

  it('returns 422 VALIDATION_ERROR on an unknown stage', async () => {
    const response = await apiPost('/v1/crm/deals/seed-deal-01/transition', {
      to_stage: 'not_a_stage',
      expected_version: 1,
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: { code: string; details?: { path: string }[] } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.[0]?.path).toBe('to_stage');
  });

  it('treats a same-stage move as a no-op', async () => {
    const response = await apiPost('/v1/crm/deals/seed-deal-01/transition', {
      to_stage: 'new',
      expected_version: 1,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { version: number; data: { stage: string } } };
    expect(body.data.data.stage).toBe('new');
    expect(body.data.version).toBe(1);
  });

  it('answers metrics with definition and source_coverage', async () => {
    const open = await apiGet('/v1/crm/metrics?metric=deals_open_count');
    expect(open.data.key).toBe('deals_open_count');
    expect(open.data.unit).toBe('count');
    expect(open.data.value).toBe(8);
    expect(open.data.definition).toBeTruthy();
    expect(typeof open.data.source_coverage).toBe('number');

    const value = await apiGet('/v1/crm/metrics?metric=deals_open_value_minor');
    expect(value.data.unit).toBe('minor_currency');
    expect(value.data.value).toBe(995000);
    expect(value.data.source_coverage).toBeCloseTo(0.875);

    const bad = await fetch(`${BASE}/v1/crm/metrics?metric=bogus`, { headers: WORKSPACE });
    expect(bad.status).toBe(400);
  });

  it('serves deterministic segment members with cursor paging', async () => {
    // Two qualified contacts plus one that does not match the segment filter.
    for (const name of ['Qualified One', 'Qualified Two', 'Other Person']) {
      const created = await apiPost('/v1/objects', {
        type_id: '11111111-1111-4111-8111-111111111111',
        data: {
          name,
          lifecycle_stage: name === 'Other Person' ? 'new' : 'qualified',
        },
      });
      expect(created.status).toBe(200);
    }
    const first = await apiGet('/v1/crm/segments/seed-segment-qualified/members');
    const rows1 = first.data as unknown as { id: string; data: Record<string, unknown> }[];
    expect(rows1.map((row) => row.data.name)).toEqual(['Qualified One', 'Qualified Two']);
    const second = await apiGet('/v1/crm/segments/seed-segment-qualified/members');
    const rows2 = second.data as unknown as { id: string }[];
    expect(rows2.map((row) => row.id)).toEqual(rows1.map((row) => row.id));
    expect(second.meta?.next_cursor ?? null).toBeNull();
  });

  it('creates views and lists them newest first', async () => {
    const created = await apiPost('/v1/crm/views', {
      type: 'deal',
      filter_ast: { op: 'and', clauses: [{ field: 'stage', cmp: 'eq', value: 'new' }] },
      sort: [],
      columns: ['title'],
    });
    expect(created.status).toBe(200);
    const list = await apiGet('/v1/crm/views?type=deal');
    const rows = list.data as unknown as { type: string; columns: string[] }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe('deal');
    expect(rows[0]?.columns).toEqual(['title']);
  });

  it('rejects an invalid pipeline definition with 422', async () => {
    const response = await apiPost('/v1/crm/pipelines', {
      name: 'Bad',
      stages: [
        { key: 'New Stage!', name: 'Bad key', position: 0 },
        { key: 'dup', name: 'One', position: 0 },
        { key: 'dup', name: 'Two', position: 1 },
      ],
    });
    expect(response.status).toBe(422);
  });
});
