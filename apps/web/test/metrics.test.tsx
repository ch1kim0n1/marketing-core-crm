// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MetricCards } from '../src/components/MetricCards.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };
const DEAL_TYPE_ID = '33333333-3333-4333-8333-333333333333';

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

function card(name: string) {
  return screen.getByRole('region', { name });
}

async function apiPost(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

describe('MetricCards', () => {
  it('shows each metric value, definition and a link to the matching list', async () => {
    renderWithClient(<MetricCards />);

    const openDeals = await screen.findByRole('region', { name: 'Open deals' });
    await waitFor(() => expect(within(openDeals).getByText('8')).toBeInTheDocument());
    expect(
      within(openDeals).getByText('Counts deal records whose stage is not won or lost.'),
    ).toBeInTheDocument();
    expect(within(openDeals).getByRole('link', { name: 'See deals' })).toHaveAttribute(
      'href',
      '/pipeline',
    );

    const wonDeals = card('Won deals');
    await waitFor(() => expect(within(wonDeals).getByText('2')).toBeInTheDocument());
    expect(within(wonDeals).getByRole('link', { name: 'See won deals' })).toHaveAttribute(
      'href',
      '/pipeline',
    );

    const campaigns = card('Active campaigns');
    await waitFor(() => expect(within(campaigns).getByText('1')).toBeInTheDocument());
    expect(within(campaigns).getByRole('link', { name: 'See campaigns' })).toHaveAttribute(
      'href',
      '/campaigns',
    );

    const contacts = card('Contacts');
    await waitFor(() => expect(within(contacts).getByText('0')).toBeInTheDocument());
    expect(within(contacts).getByRole('link', { name: 'See contacts' })).toHaveAttribute(
      'href',
      '/workspace',
    );
  });

  it('shows the coverage share when only part of the records have the field', async () => {
    renderWithClient(<MetricCards />);
    const openValue = await screen.findByRole('region', { name: 'Open deal value' });
    // Seven of the eight open deals have amount_minor, so coverage is 87.5%.
    await waitFor(() =>
      expect(within(openValue).getByText('Based on 88% of records')).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(within(openValue).getByText('$9,950.00')).toBeInTheDocument(),
    );
  });

  it('shows Not available with the definition when the value is null', async () => {
    // An open EUR deal makes the open value mixed currency, so the API
    // returns value null instead of an invented total.
    const created = await apiPost('/v1/objects', {
      type_id: DEAL_TYPE_ID,
      data: { title: 'EU pilot', amount_minor: 50000, currency: 'EUR', stage: 'qualified' },
    });
    expect(created.status).toBe(200);

    renderWithClient(<MetricCards />);
    const openValue = await screen.findByRole('region', { name: 'Open deal value' });
    await waitFor(() =>
      expect(within(openValue).getByText('Not available')).toBeInTheDocument(),
    );
    expect(within(openValue).getByText(/mixed currencies/)).toBeInTheDocument();
    expect(within(openValue).getByRole('link', { name: 'See deals' })).toBeInTheDocument();
  });

  it('shows an error panel with retry per card and recovers', async () => {
    let companiesCalls = 0;
    server.use(
      // MSW matches paths without the query string, so pick the metric inside
      // the resolver. Returning undefined lets other metrics hit the default
      // handler.
      http.get(/\/v1\/crm\/metrics/, ({ request }) => {
        const metric = new URL(request.url).searchParams.get('metric');
        if (metric !== 'companies_total') return undefined;
        companiesCalls += 1;
        if (companiesCalls === 1) {
          return HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'Metrics are down.', request_id: 'r-m' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          data: {
            key: 'companies_total',
            value: 0,
            unit: 'count',
            window: 'all',
            timezone: 'UTC',
            freshness_at: '2026-01-01T00:00:00.000Z',
            definition: 'Counts every company record in this workspace.',
            source_coverage: 1,
          },
          meta: { request_id: 'r-m' },
        });
      }),
    );

    renderWithClient(<MetricCards />);
    const companies = await screen.findByRole('region', { name: 'Companies' });
    await waitFor(() =>
      expect(within(companies).getByText('Metrics are down.')).toBeInTheDocument(),
    );
    // Other cards still load while one fails.
    const openDeals = card('Open deals');
    await waitFor(() => expect(within(openDeals).getByText('8')).toBeInTheDocument());

    fireEvent.click(within(companies).getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(
        within(companies).getByText('Counts every company record in this workspace.'),
      ).toBeInTheDocument(),
    );
    expect(companiesCalls).toBe(2);
  });

  it('shows an empty state when every metric is zero', async () => {
    server.use(
      http.get(/\/v1\/crm\/metrics/, ({ request }) => {
        const metric = new URL(request.url).searchParams.get('metric') ?? '';
        return HttpResponse.json({
          data: {
            key: metric,
            value: 0,
            unit: 'count',
            window: 'all',
            timezone: 'UTC',
            freshness_at: '2026-01-01T00:00:00.000Z',
            definition: 'Counts records in this workspace.',
            source_coverage: 1,
          },
          meta: { request_id: 'r-m' },
        });
      }),
    );

    renderWithClient(<MetricCards />);
    expect(await screen.findByText('No records yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Import a file' })).toHaveAttribute('href', '/');
    // Cards still render their zero values under the empty state.
    const openDeals = card('Open deals');
    await waitFor(() => expect(within(openDeals).getByText('0')).toBeInTheDocument());
  });
});
