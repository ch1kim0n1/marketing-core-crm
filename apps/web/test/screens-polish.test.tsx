// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PipelineBoard } from '../src/components/PipelineBoard.tsx';
import { WorkspaceBrowser } from '../src/components/WorkspaceBrowser.tsx';
import {
  clearSelection,
  EMPTY_SELECTION,
  isSelected,
  rangeSelect,
  selectionCount,
  setPageSelection,
  toggleRow,
} from '../src/lib/screens/bulkSelect.ts';
import { resetArchivedObjects } from '../src/lib/screens/archived.ts';
import { loadTablePrefs, saveTablePrefs } from '../src/lib/screens/tablePrefs.ts';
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

async function seedContacts(names: string[]) {
  for (const name of names) {
    const response = await apiPost('/v1/objects', {
      type_id: CONTACT_TYPE_ID,
      data: { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` },
    });
    expect(response.status).toBe(200);
  }
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  resetArchivedObjects();
  window.localStorage.clear();
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});

describe('bulk selection model', () => {
  const page = ['a', 'b', 'c', 'd', 'e'];

  it('toggles one row and moves the anchor', () => {
    let selection = toggleRow(EMPTY_SELECTION, 'b');
    expect(selection.ids).toEqual(['b']);
    expect(selection.anchor).toBe('b');
    selection = toggleRow(selection, 'b');
    expect(selection.ids).toEqual([]);
    expect(isSelected(selection, 'b')).toBe(false);
  });

  it('selects the range between the anchor and a shift target', () => {
    let selection = toggleRow(EMPTY_SELECTION, 'b');
    selection = rangeSelect(selection, page, 'd');
    expect(selection.ids).toEqual(['b', 'c', 'd']);
    // Shift upward keeps existing picks outside the range.
    selection = toggleRow(selection, 'a');
    selection = rangeSelect(selection, page, 'b');
    expect(selection.ids).toEqual(['b', 'c', 'd', 'a']);
  });

  it('falls back to a toggle when there is no anchor on the page', () => {
    const selection = rangeSelect(EMPTY_SELECTION, page, 'c');
    expect(selection.ids).toEqual(['c']);
    expect(selection.anchor).toBe('c');
  });

  it('selects every row on the page and clears the whole selection', () => {
    let selection = toggleRow(EMPTY_SELECTION, 'x');
    selection = setPageSelection(selection, page, true);
    expect(selectionCount(selection)).toBe(6);
    expect(page.every((id) => isSelected(selection, id))).toBe(true);
    selection = setPageSelection(selection, page, false);
    expect(selection).toEqual(clearSelection());
  });
});

describe('table preferences', () => {
  it('round-trips columns and density through localStorage', () => {
    saveTablePrefs('contact', { columns: ['name', 'email'], density: 'compact' });
    expect(loadTablePrefs('contact')).toEqual({ columns: ['name', 'email'], density: 'compact' });
    saveTablePrefs('contact', { columns: null, density: 'comfortable' });
    expect(loadTablePrefs('contact')).toEqual({ columns: null, density: 'comfortable' });
  });

  it('keeps working when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => saveTablePrefs('contact', { columns: ['name'], density: 'compact' })).not.toThrow();
    expect(loadTablePrefs('contact')).toEqual({ columns: null, density: 'comfortable' });
  });
});

describe('WorkspaceBrowser bulk archive', () => {
  it('selects rows, confirms the count, archives and undoes them all', async () => {
    await seedContacts(['Ada Lovelace', 'Grace Hopper', 'Alan Turing']);
    renderWithClient(<WorkspaceBrowser />);

    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Select Ada Lovelace'));
    fireEvent.click(screen.getByLabelText('Select Grace Hopper'));
    fireEvent.click(screen.getByLabelText('Select Alan Turing'));

    const bar = screen.getByRole('region', { name: 'Selected contacts' });
    expect(within(bar).getByText('3 selected')).toBeInTheDocument();
    // Segments are rule-based, so hand-picked members are not offered.
    expect(within(bar).queryByRole('button', { name: /segment/i })).not.toBeInTheDocument();

    fireEvent.click(within(bar).getByRole('button', { name: 'Archive' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Archive 3 contacts?')).toBeInTheDocument();
    expect(
      within(dialog).getByText('This archives 3 contacts. You can restore each one afterwards.'),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Archive 3 contacts' }));

    const notifications = screen.getByRole('region', { name: 'Notifications' });
    expect(await within(notifications).findByText('Archived 3 contacts.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument());
    expect(screen.queryByText('Grace Hopper')).not.toBeInTheDocument();
    expect(screen.queryByText('Alan Turing')).not.toBeInTheDocument();

    fireEvent.click(within(notifications).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('Grace Hopper')).toBeInTheDocument();
    expect(screen.getByText('Alan Turing')).toBeInTheDocument();
  });
});

describe('PipelineBoard undo and retry', () => {
  async function renderBoard() {
    renderWithClient(<PipelineBoard />);
    await screen.findByText('Website redesign');
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    return screen.findByLabelText('Stage for Website redesign');
  }

  it('moves a deal and the toast undo moves it back', async () => {
    const select = await renderBoard();
    fireEvent.change(select, { target: { value: 'qualified' } });
    await waitFor(() => expect(select).toHaveValue('qualified'));

    const notifications = screen.getByRole('region', { name: 'Notifications' });
    expect(await within(notifications).findByText('Moved Website redesign to Qualified.')).toBeInTheDocument();
    fireEvent.click(within(notifications).getByRole('button', { name: 'Undo' }));

    await waitFor(() => expect(select).toHaveValue('new'));
  });

  it('shows an error panel with retry after a failed move and retries', async () => {
    server.use(
      http.post(/\/v1\/crm\/deals\/[^/]+\/transition$/, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'The move failed.', request_id: 'r-err' } },
          { status: 500 },
        ),
      ),
    );
    const select = await renderBoard();
    fireEvent.change(select, { target: { value: 'won' } });

    expect(await screen.findByText('Website redesign could not be moved.')).toBeInTheDocument();
    expect(screen.getByText('The move failed.')).toBeInTheDocument();
    // The optimistic move rolled back to the server stage.
    await waitFor(() => expect(select).toHaveValue('new'));

    server.resetHandlers();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(select).toHaveValue('won'));
  });
});
