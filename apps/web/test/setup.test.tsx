// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SourcePicker, estimatedImports } from '../src/components/setup/SourcePicker.tsx';
import { SetupProgress } from '../src/components/setup/SetupProgress.tsx';
import { SetupResult, resultTitle } from '../src/components/setup/SetupResult.tsx';
import { SetupScreen } from '../src/components/setup/SetupScreen.tsx';
import type { ConnectorProviderInfo } from '../src/lib/connectors.ts';
import type { SetupItem, SetupRun } from '../src/lib/setup.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/setup',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  window.sessionStorage.clear();
});
afterEach(() => server.resetHandlers());

function provider(partial: Partial<ConnectorProviderInfo> & Pick<ConnectorProviderInfo, 'provider' | 'name'>): ConnectorProviderInfo {
  return {
    configured: true,
    account: null,
    ...partial,
  } as ConnectorProviderInfo;
}

function item(partial: Partial<SetupItem> & Pick<SetupItem, 'import_id' | 'label' | 'status'>): SetupItem {
  return {
    source: 'file',
    reasons: [],
    records: null,
    notes: [],
    ...partial,
  };
}

function run(partial: Partial<SetupRun> & Pick<SetupRun, 'id' | 'state'>): SetupRun {
  return {
    created_by: '11111111-1111-4111-8111-111111111111',
    created_at: new Date().toISOString(),
    finished_at: null,
    undone_at: null,
    items: [],
    summary: null,
    readiness: null,
    suggestions: [],
    ...partial,
  };
}

describe('SourcePicker', () => {
  it('adds files, caps at ten and skips unsupported types', () => {
    const onFilesChange = vi.fn();
    const { rerender } = render(
      <SourcePicker
        files={[]}
        onFilesChange={onFilesChange}
        providers={[]}
        selectedProviders={[]}
        onToggleProvider={vi.fn()}
      />,
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const csv = new File(['a,b'], 'contacts.csv', { type: 'text/csv' });
    const exe = new File(['x'], 'tool.exe', { type: 'application/octet-stream' });
    fireEvent.change(input, { target: { files: [csv, exe] } });
    expect(onFilesChange).toHaveBeenCalledWith([csv]);
    expect(screen.getByRole('alert')).toHaveTextContent('skipped');

    const ten = Array.from({ length: 10 }, (_, i) => new File(['x'], `f${i}.csv`));
    fireEvent.change(input, { target: { files: ten } });
    expect(onFilesChange).toHaveBeenLastCalledWith(ten);

    rerender(
      <SourcePicker
        files={ten}
        onFilesChange={onFilesChange}
        providers={[]}
        selectedProviders={[]}
        onToggleProvider={vi.fn()}
      />,
    );
    expect(input).toBeDisabled();
  });

  it('shows a checkbox for connected providers and a settings link otherwise', () => {
    const onToggle = vi.fn();
    render(
      <SourcePicker
        files={[]}
        onFilesChange={vi.fn()}
        providers={[
          provider({
            provider: 'hubspot',
            name: 'HubSpot',
            account: { status: 'connected' } as ConnectorProviderInfo['account'],
          }),
          provider({ provider: 'pipedrive', name: 'Pipedrive', configured: false }),
        ]}
        selectedProviders={[]}
        onToggleProvider={onToggle}
      />,
    );
    const checkbox = screen.getByRole('checkbox', { name: /Also pull from HubSpot/ });
    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledWith('hubspot', true);
    expect(screen.getByRole('link', { name: /Open Settings, Connections/ })).toHaveAttribute(
      'href',
      '/settings?tab=connections',
    );
  });

  it('estimates imports from files plus providers', () => {
    expect(estimatedImports(2, 1)).toBe(2 + 3);
    expect(estimatedImports(10, 0)).toBe(10);
  });
});

describe('SetupProgress', () => {
  it('shows every item status, reasons and review links', () => {
    render(
      <SetupProgress
        items={[
          item({ import_id: 'i1', label: 'contacts.csv', status: 'working' }),
          item({
            import_id: 'i2',
            label: 'messy names.csv',
            status: 'needs_review',
            reasons: ['Two rows share a name'],
            records: 4,
          }),
          item({ import_id: 'i3', label: 'broken.json', status: 'failed', reasons: ['Bad JSON'] }),
          item({ import_id: 'i4', label: 'companies.csv', status: 'complete', records: 9 }),
        ]}
      />,
    );
    expect(screen.getByText('contacts.csv')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
    expect(screen.getByText('Needs your eyes')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.getByText('Two rows share a name')).toBeInTheDocument();
    const reviewLinks = screen.getAllByRole('link', { name: 'Review' });
    expect(reviewLinks).toHaveLength(2);
    expect(reviewLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/imports/i2',
      '/imports/i3',
    ]);
  });
});

describe('SetupResult', () => {
  it('lists counts, needs-your-eyes reasons and confirms undo', () => {
    const onUndo = vi.fn();
    const target = run({
      id: 'run-1',
      state: 'NEEDS_REVIEW',
      items: [
        item({ import_id: 'i1', label: 'a.csv', status: 'complete', records: 3 }),
        item({
          import_id: 'i2',
          label: 'messy.csv',
          status: 'needs_review',
          reasons: ['Unclear owner column'],
        }),
      ],
      summary: {
        records_by_type: { contact: 3 },
        imports_complete: 1,
        imports_total: 2,
      },
      readiness: { overall_level: 3, overall_label: 'Usable' },
      suggestions: [],
    });
    render(
      <SetupResult run={target} earlierRuns={[]} onUndo={onUndo} onViewRun={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { name: resultTitle('NEEDS_REVIEW') })).toBeInTheDocument();
    expect(screen.getByText('Usable')).toBeInTheDocument();
    expect(screen.getByText('Unclear owner column')).toBeInTheDocument();
    expect(screen.getByText('Contact: 3')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 imports complete')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Undo everything/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/edited are kept/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Undo everything/ }));
    expect(onUndo).toHaveBeenCalledTimes(1);
  });
});

function renderScreen() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SetupScreen />
    </QueryClientProvider>,
  );
}

describe('SetupScreen orchestration', () => {
  it('runs the one-click flow to a result with a needs-review item and undo', async () => {
    renderScreen();
    const messy = new File(['name\n messy row'], 'messy-leads.csv', { type: 'text/csv' });
    const clean = new File(['name\nAda'], 'clean-leads.csv', { type: 'text/csv' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [messy, clean] } });
    expect(await screen.findByText('messy-leads.csv')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Set up my CRM' }));

    // The run is created after the file imports finish, then progress polls.
    expect(
      await screen.findByRole('heading', { name: 'Setting up your CRM' }, { timeout: 20000 }),
    ).toBeInTheDocument();

    // Wait for the run to leave RUNNING into the result view.
    await waitFor(
      () => {
        expect(
          screen.queryByRole('heading', { name: 'Setting up your CRM' }),
        ).not.toBeInTheDocument();
      },
      { timeout: 30000 },
    );

    expect(await screen.findByText('messy-leads.csv')).toBeInTheDocument();
    expect(screen.getAllByText('Needs your eyes').length).toBeGreaterThan(0);
    expect(screen.getByText(/Usable/)).toBeInTheDocument();

    // Undo rolls the run back.
    fireEvent.click(screen.getByRole('button', { name: /Undo everything/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Undo everything/ }));
    await waitFor(() => {
      expect(screen.getByText(/rolled back/i)).toBeInTheDocument();
    });
  }, 60000);
});

describe('SetupResult notes', () => {
  it('shows columns that were left out under Good to know', () => {
    const finished = run({
      id: '22222222-2222-4222-8222-222222222222',
      state: 'DONE',
      items: [
        item({
          import_id: '33333333-3333-4333-8333-333333333333',
          label: 'contacts.csv',
          status: 'complete',
          records: 12,
          notes: ['Left out, no matching field: contact_id.'],
        }),
      ],
      summary: { records_by_type: { contact: 12 }, imports_complete: 1, imports_total: 1 },
    });
    render(<SetupResult run={finished} earlierRuns={[]} onUndo={vi.fn()} onViewRun={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Good to know' })).toBeTruthy();
    expect(screen.getByText('Left out, no matching field: contact_id.')).toBeTruthy();
  });
});
