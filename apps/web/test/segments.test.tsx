// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { SegmentsScreen } from '../src/components/SegmentsScreen.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };
const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';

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

async function apiPost(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

async function seedContact(data: Record<string, unknown>) {
  const response = await apiPost('/v1/objects', { type_id: CONTACT_TYPE_ID, data });
  expect(response.status).toBe(200);
}

async function seedQualifiedContacts() {
  await seedContact({ name: 'Qualified One', email: 'one@example.com', lifecycle_stage: 'qualified' });
  await seedContact({ name: 'Qualified Two', email: 'two@example.com', lifecycle_stage: 'qualified' });
  await seedContact({ name: 'Other Person', email: 'other@example.com', lifecycle_stage: 'new' });
}

function membersRegion(name: string) {
  return screen.getByRole('region', { name: `Members of ${name}` });
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

describe('SegmentsScreen states', () => {
  it('shows a loading state while data is on its way', () => {
    renderWithClient(<SegmentsScreen />);
    expect(screen.getByText('Loading your segments…')).toBeInTheDocument();
  });

  it('shows an error state with retry when loading fails', async () => {
    server.use(
      http.get(/\/v1\/object-types$/, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'Server is down.', request_id: 'r1' } },
          { status: 500 },
        ),
      ),
    );
    renderWithClient(<SegmentsScreen />);
    expect(await screen.findByText('We could not load your segments.')).toBeInTheDocument();
    expect(screen.getByText('Server is down.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows the empty state when no segments exist', async () => {
    server.use(
      http.get(/\/v1\/objects$/, () =>
        HttpResponse.json({ data: [], meta: { request_id: 't', next_cursor: null } }),
      ),
    );
    renderWithClient(<SegmentsScreen />);
    expect(await screen.findByText('No segments yet')).toBeInTheDocument();
    expect(screen.getByLabelText('Segment name')).toBeInTheDocument();
  });
});

describe('SegmentsScreen list and members', () => {
  it('lists the seeded segment and opens its members', async () => {
    await seedQualifiedContacts();
    renderWithClient(<SegmentsScreen />);
    const list = await screen.findByRole('region', { name: 'Saved segments' });
    expect(within(list).getByText('Qualified contacts')).toBeInTheDocument();
    expect(within(list).getByText('2')).toBeInTheDocument();

    fireEvent.click(within(list).getByRole('button', { name: 'Open' }));
    const members = membersRegion('Qualified contacts');
    expect(await within(members).findByText('2 members')).toBeInTheDocument();
    expect(within(members).getByText('Qualified One')).toBeInTheDocument();
    expect(within(members).getByText('Qualified Two')).toBeInTheDocument();
    expect(within(members).queryByText('Other Person')).not.toBeInTheDocument();
    expect(within(members).getByText('Contacts where Stage equals qualified')).toBeInTheDocument();
  });

  it('pages members with Load more without duplicates', async () => {
    const member = (id: string, name: string) => ({
      id,
      type_id: CONTACT_TYPE_ID,
      data: { name, email: `${id}@example.com` },
      version: 1,
      source_ref: null,
      created_at: '2025-01-01T00:00:00.000Z',
      updated_at: '2025-01-01T00:00:00.000Z',
    });
    server.use(
      http.get(/\/v1\/crm\/segments\/[^/]+\/members$/, ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        if (!cursor) {
          return HttpResponse.json({
            data: [member('m-1', 'Member One'), member('m-2', 'Member Two')],
            meta: { request_id: 't', next_cursor: '2', member_count: 3 },
          });
        }
        // The second page repeats m-2 to prove the UI dedupes by id.
        return HttpResponse.json({
          data: [member('m-2', 'Member Two'), member('m-3', 'Member Three')],
          meta: { request_id: 't', next_cursor: null, member_count: 3 },
        });
      }),
    );
    renderWithClient(<SegmentsScreen />);
    const list = await screen.findByRole('region', { name: 'Saved segments' });
    fireEvent.click(within(list).getByRole('button', { name: 'Open' }));
    const members = membersRegion('Qualified contacts');
    await within(members).findByText('Member One');
    fireEvent.click(within(members).getByRole('button', { name: 'Load more' }));
    await within(members).findByText('Member Three');
    expect(within(members).getAllByText('Member Two')).toHaveLength(1);
    expect(within(members).getByText('Showing 3 of 3')).toBeInTheDocument();
  });
});

describe('SegmentsScreen builder', () => {
  it('shows the plain-words summary for AND and OR', async () => {
    renderWithClient(<SegmentsScreen />);
    await screen.findByRole('region', { name: 'Saved segments' });

    fireEvent.change(screen.getByLabelText('Field for condition 1'), { target: { value: 'lifecycle_stage' } });
    fireEvent.change(screen.getByLabelText('Value for condition 1'), { target: { value: 'qualified' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add condition' }));
    fireEvent.change(screen.getByLabelText('Field for condition 2'), { target: { value: 'email' } });
    fireEvent.change(screen.getByLabelText('Operator for condition 2'), { target: { value: 'is_not_empty' } });

    expect(
      screen.getByText('Contacts where Stage equals qualified AND Email is not empty'),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('How to combine conditions in group 1'), {
      target: { value: 'or' },
    });
    expect(
      screen.getByText('Contacts where Stage equals qualified OR Email is not empty'),
    ).toBeInTheDocument();
  });

  it('saves a segment and shows its count and members', async () => {
    await seedQualifiedContacts();
    renderWithClient(<SegmentsScreen />);
    await screen.findByRole('region', { name: 'Saved segments' });

    fireEvent.change(screen.getByLabelText('Segment name'), { target: { value: 'Paying stage' } });
    fireEvent.change(screen.getByLabelText('Field for condition 1'), { target: { value: 'lifecycle_stage' } });
    fireEvent.change(screen.getByLabelText('Value for condition 1'), { target: { value: 'qualified' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add condition' }));
    fireEvent.change(screen.getByLabelText('Field for condition 2'), { target: { value: 'email' } });
    fireEvent.change(screen.getByLabelText('Operator for condition 2'), { target: { value: 'is_not_empty' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save segment' }));

    const members = await screen.findByRole('region', { name: 'Members of Paying stage' });
    expect(await within(members).findByText('2 members')).toBeInTheDocument();
    expect(within(members).getByText('Qualified One')).toBeInTheDocument();
    expect(within(members).getByText('Qualified Two')).toBeInTheDocument();
    expect(within(members).queryByText('Other Person')).not.toBeInTheDocument();

    const list = screen.getByRole('region', { name: 'Saved segments' });
    await waitFor(() => expect(within(list).getByText('Paying stage')).toBeInTheDocument());
  });

  it('shows API validation errors next to the form', async () => {
    server.use(
      http.post(/\/v1\/crm\/segments$/, () =>
        HttpResponse.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'filter_ast.clauses must be a non-empty array',
              request_id: 'r-seg',
            },
          },
          { status: 422 },
        ),
      ),
    );
    renderWithClient(<SegmentsScreen />);
    await screen.findByRole('region', { name: 'Saved segments' });

    fireEvent.change(screen.getByLabelText('Segment name'), { target: { value: 'Broken' } });
    fireEvent.change(screen.getByLabelText('Field for condition 1'), { target: { value: 'email' } });
    fireEvent.change(screen.getByLabelText('Operator for condition 1'), { target: { value: 'is_not_empty' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save segment' }));

    const form = screen.getByRole('form', { name: 'New segment' });
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      'filter_ast.clauses must be a non-empty array',
    );
  });
});
