// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceBrowser } from '../src/components/WorkspaceBrowser.tsx';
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

async function apiGet(path: string) {
  const response = await fetch(`${BASE}${path}`, { headers: WORKSPACE });
  return response.json() as Promise<{ data: Record<string, unknown>[] }>;
}

async function seedContacts() {
  for (const data of [
    { name: 'Ada Lovelace', email: 'ada@example.com', lifecycle_stage: 'qualified' },
    { name: 'Grace Hopper', email: 'grace@example.com', lifecycle_stage: 'new' },
  ]) {
    const response = await apiPost('/v1/objects', { type_id: CONTACT_TYPE_ID, data });
    expect(response.status).toBe(200);
  }
}

const VIEW_TAB = 'Name contains ada OR Email contains ada';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());

describe('WorkspaceBrowser saved views', () => {
  it('saves the current filter as a view and applies it from the tab strip', async () => {
    await seedContacts();
    renderWithClient(<WorkspaceBrowser />);

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Grace Hopper')).toBeInTheDocument();

    // Saving needs a filter, so the button starts disabled.
    const saveButton = screen.getByRole('button', { name: 'Save this view' });
    expect(saveButton).toBeDisabled();
    expect(
      await screen.findByText(
        'No saved views yet. Search or filter the table, then save the view to reuse it.',
      ),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search records'), { target: { value: 'ada' } });
    await waitFor(() => expect(screen.queryByText('Grace Hopper')).not.toBeInTheDocument());
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    await waitFor(() => expect(saveButton).toBeEnabled());

    fireEvent.click(saveButton);

    const viewTab = await screen.findByRole('tab', { name: VIEW_TAB });
    await waitFor(() => expect(viewTab).toHaveAttribute('aria-selected', 'true'));
    // The applied view keeps the table filtered after the search box clears.
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.queryByText('Grace Hopper')).not.toBeInTheDocument();

    // The server stored the view with the current filter, sort and columns.
    const list = await apiGet('/v1/crm/views?type=contact');
    expect(list.data).toHaveLength(1);
    const stored = list.data[0]!;
    expect(stored.type).toBe('contact');
    expect(stored.sort).toEqual([]);
    expect(stored.columns).toEqual(['name', 'email', 'phone']);
    expect(stored.filter_ast).toEqual({
      op: 'or',
      clauses: [
        { field: 'name', cmp: 'contains', value: 'ada' },
        { field: 'email', cmp: 'contains', value: 'ada' },
      ],
    });

    // Applying the saved view again after clearing keeps the same filter.
    fireEvent.click(screen.getByRole('tab', { name: 'All contacts' }));
    expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: VIEW_TAB }));
    await waitFor(() => expect(screen.queryByText('Grace Hopper')).not.toBeInTheDocument());
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
  });
});
