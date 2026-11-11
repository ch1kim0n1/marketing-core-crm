// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AreaCard } from '../src/components/readiness/AreaCard.tsx';
import { LevelDots } from '../src/components/readiness/LevelDots.tsx';
import { MetricRow } from '../src/components/readiness/MetricRow.tsx';
import { ReadinessScreen } from '../src/components/readiness/ReadinessScreen.tsx';
import type { ReadinessArea, ReadinessMetric, ReadinessReport } from '../src/lib/connectors.ts';
import { MOCK_CURRENT_PRINCIPAL_ID } from '../src/lib/record/types.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  window.sessionStorage.clear();
});
afterEach(() => server.resetHandlers());

function renderScreen() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ReadinessScreen />
    </QueryClientProvider>,
  );
}

function metric(partial: Partial<ReadinessMetric> & Pick<ReadinessMetric, 'key' | 'label'>): ReadinessMetric {
  return {
    value: null,
    unit: 'percent',
    level: null,
    target: 'target',
    count: null,
    total: null,
    examples: [],
    action: null,
    ...partial,
  };
}

function area(partial: Partial<ReadinessArea> & Pick<ReadinessArea, 'key' | 'title'>): ReadinessArea {
  return {
    level: 3,
    recommendation: 'next',
    summary: 'A plain sentence about the area.',
    metrics: [],
    ...partial,
  };
}

function report(partial: Partial<ReadinessReport>): ReadinessReport {
  return {
    generated_at: '2026-11-10T12:00:00.000Z',
    overall_level: 3,
    overall_label: 'Usable',
    areas: [],
    history: [],
    ...partial,
  };
}

// ------------------------------------------------------------- LevelDots

describe('LevelDots', () => {
  it('always shows the level as text, never dots alone', () => {
    render(<LevelDots level={4} />);
    expect(screen.getByText('Level 4 of 5')).toBeInTheDocument();
    expect(screen.getByLabelText('Level 4 of 5, Solid')).toBeInTheDocument();
  });

  it('reads No data when the level is null', () => {
    render(<LevelDots level={null} />);
    expect(screen.getByText('No data')).toBeInTheDocument();
  });
});

// ------------------------------------------------------------- AreaCard

describe('AreaCard', () => {
  const sample = area({
    key: 'data_quality',
    title: 'Data quality',
    level: 1,
    recommendation: 'fix_now',
    metrics: [
      metric({
        key: 'contacts_with_email',
        label: 'Contacts with an email address',
        value: 68.3,
        level: 2,
        count: 82,
        total: 120,
        examples: [{ id: '11111111-1111-4111-8111-111111111111', label: 'Ada Example' }],
        action: {
          kind: 'open_records',
          type_key: 'contact',
          label: 'Show contacts without an email',
          filter_ast: { op: 'and', clauses: [{ field: 'email', cmp: 'is_null' }] } as never,
        },
      }),
    ],
  });

  it('shows the badge and hides metrics until expanded', () => {
    render(<AreaCard area={sample} />);
    const card = screen.getByRole('region', { name: 'Data quality' });
    expect(within(card).getByText('Fix now')).toBeInTheDocument();
    expect(within(card).queryByText('Contacts with an email address')).not.toBeInTheDocument();
    const toggle = within(card).getByRole('button', { name: /Data quality/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByText('Contacts with an email address')).toBeInTheDocument();
  });

  it('links examples to records and the action to the filtered list', () => {
    render(
      <ul>
        <MetricRow metric={sample.metrics[0]!} />
      </ul>,
    );
    const example = screen.getByRole('link', { name: 'Ada Example' });
    expect(example).toHaveAttribute('href', '/workspace?record=11111111-1111-4111-8111-111111111111');
    const action = screen.getByRole('link', { name: 'Show contacts without an email' });
    expect(action.getAttribute('href')).toContain('/workspace?');
    expect(action.getAttribute('href')).toContain('type=contact');
    expect(action.getAttribute('href')).toContain('filter=');
    expect(screen.getByText(/68\.3% \(82 of 120\)/)).toBeInTheDocument();
  });
});

// ----------------------------------------------------------- ReadinessScreen

describe('ReadinessScreen', () => {
  it('renders the mock report with every required state', async () => {
    renderScreen();
    expect(await screen.findByText('Usable')).toBeInTheDocument();
    // Six areas with their recommendation badges.
    for (const badge of ['Fix now', 'Next', 'Leave', 'No data']) {
      expect(screen.getAllByText(badge).length).toBeGreaterThan(0);
    }
    const fixNow = screen.getByRole('region', { name: 'Data quality' });
    expect(within(fixNow).getByText('Fix now')).toBeInTheDocument();
    const leave = screen.getByRole('region', { name: 'Connections between records' });
    expect(within(leave).getByText('Leave')).toBeInTheDocument();
    const noData = screen.getByRole('region', { name: 'Ownership and access' });
    expect(within(noData).getAllByText('No data').length).toBeGreaterThan(0);
    // History from the seeded snapshots.
    expect(screen.getByText(/level 3 of 5/)).toBeInTheDocument();
  });

  it('expands an area to show metrics, examples and the action link', async () => {
    renderScreen();
    const card = await screen.findByRole('region', { name: 'Data quality' });
    fireEvent.click(within(card).getByRole('button', { name: /Data quality/ }));
    expect(await within(card).findByText('Contacts with an email address')).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Ada Example' })).toBeInTheDocument();
    expect(
      within(card).getByRole('link', { name: 'Show contacts without an email' }),
    ).toBeInTheDocument();
    // A no-data metric shows No data and invents no value.
    const access = screen.getByRole('region', { name: 'Ownership and access' });
    fireEvent.click(within(access).getByRole('button', { name: /Ownership and access/ }));
    expect(await within(access).findByText('Invitations past their expiry date')).toBeInTheDocument();
    expect(within(access).getAllByText('No data').length).toBeGreaterThan(0);
  });

  it('saves a snapshot for a member with audit:read', async () => {
    renderScreen();
    const save = await screen.findByRole('button', { name: 'Save snapshot' });
    fireEvent.click(save);
    expect(await screen.findByText('Snapshot saved.')).toBeInTheDocument();
    // The saved snapshot joins the two seeded ones at the top of the trend.
    await waitFor(() =>
      expect(screen.getAllByText(/level 3 of 5 \(Usable\)/).length).toBeGreaterThanOrEqual(2),
    );
  });

  it('hides the snapshot button for a member without audit:read', async () => {
    server.use(
      http.get(/\/v1\/workspace\/members$/, () =>
        HttpResponse.json({
          data: [
            {
              principal_id: MOCK_CURRENT_PRINCIPAL_ID,
              role: 'member',
              role_id: 'role-member',
              email: null,
              capabilities: ['object:read', 'import:create'],
              created_at: '2025-08-14T09:00:00.000Z',
            },
          ],
          meta: { request_id: 'req-1' },
        }),
      ),
    );
    renderScreen();
    expect(await screen.findByText('Usable')).toBeInTheDocument();
    expect(
      await screen.findByText('Only people who can see the activity log can save snapshots.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save snapshot' })).not.toBeInTheDocument();
  });

  it('handles an empty report without crashing', async () => {
    server.use(
      http.get(/\/v1\/diagnostics\/readiness$/, () =>
        HttpResponse.json({
          data: report({ overall_level: null, overall_label: 'Not enough data yet' }),
          meta: { request_id: 'req-1' },
        }),
      ),
    );
    renderScreen();
    expect(await screen.findByText('Not enough data yet')).toBeInTheDocument();
    expect(screen.getByText('No snapshots yet.')).toBeInTheDocument();
  });
});
