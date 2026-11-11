// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AgentPanel } from '../src/components/agent/AgentPanel.tsx';
import { ApprovalsScreen } from '../src/components/agent/ApprovalsScreen.tsx';
import { OverviewScreen } from '../src/components/agent/OverviewScreen.tsx';
import { PlanCard } from '../src/components/agent/PlanCard.tsx';
import { AskScreen } from '../src/components/AskScreen.tsx';
import { useAgentPendingCount, type AgentPlan, type AgentStepOutcome, type AgentStepView } from '../src/lib/agent.ts';
import { MOCK_CURRENT_PRINCIPAL_ID } from '../src/lib/record/types.ts';
import type { WorkspaceMember } from '../src/lib/settings.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function json(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function envelope(data: unknown) {
  return { data, meta: { request_id: 'test-request', next_cursor: null } };
}

function apiError(code: string, message: string, status: number) {
  return json({ error: { code, message, request_id: 'test-request' } }, status);
}

// The signed-in mock principal as a viewer: no agent:execute, no admin.
function viewerMembers(): WorkspaceMember[] {
  return [
    {
      principal_id: MOCK_CURRENT_PRINCIPAL_ID,
      role: 'viewer',
      role_id: '99999999-9999-4999-8999-999999999999',
      email: 'owner.example@example.test',
      capabilities: ['object:read'],
      created_at: '2026-01-01T00:00:00.000Z',
    },
  ];
}

function useViewerMembers() {
  server.use(
    http.get(/\/v1\/workspace\/members$/, () => json(envelope(viewerMembers()))),
  );
}

function step(partial: Partial<AgentStepView> & Pick<AgentStepView, 'step' | 'type'>): AgentStepView {
  return {
    input: { type: partial.type } as unknown as AgentStepView['input'],
    preview: { summary: 'A plain sentence.', changes: [] },
    outcome: null,
    ...partial,
  };
}

function planFixture(partial: Partial<AgentPlan> = {}): AgentPlan {
  return {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c10',
    title: 'Test plan',
    source: 'api',
    state: 'PROPOSED',
    principal_id: MOCK_CURRENT_PRINCIPAL_ID,
    steps: [
      step({
        step: 0,
        type: 'deal.move_stage',
        preview: {
          summary: 'Move Website redesign from New to Proposal.',
          changes: [{ field: 'stage', before: 'new', after: 'proposal' }],
        },
      }),
    ],
    plan_hash: 'a'.repeat(64),
    created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    expires_at: new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString(),
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    auto: false,
    execution_error: null,
    undone_at: null,
    ...partial,
  };
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

describe('PlanCard', () => {
  it('shows the plain sentence and before/after rows for each step', () => {
    render(<PlanCard plan={planFixture()} canDecide={false} />);
    expect(screen.getByText('Move Website redesign from New to Proposal.')).toBeInTheDocument();
    expect(screen.getByText(/stage: new → proposal/)).toBeInTheDocument();
  });

  it('shows Approve and Reject on an open plan for a decider', () => {
    render(<PlanCard plan={planFixture()} canDecide />);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('shows Sent to an approver instead of controls without agent:execute', () => {
    render(<PlanCard plan={planFixture()} canDecide={false} />);
    expect(screen.getByText('Sent to an approver.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('disables actions on an expired plan', () => {
    render(
      <PlanCard
        plan={planFixture({ state: 'EXPIRED', expires_at: new Date(Date.now() - 1000).toISOString() })}
        canDecide
      />,
    );
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();
    expect(screen.getByText(/expired, so it cannot be approved/i)).toBeInTheDocument();
  });

  it('shows Undo only on a done plan and outcome text on decided steps', () => {
    const done = planFixture({
      state: 'DONE',
      decided_at: new Date().toISOString(),
      steps: [
        step({
          step: 0,
          type: 'object.update',
          preview: { summary: 'Update the deal.', changes: [] },
          outcome: {
            state: 'done',
            result: { object_id: 'x', after_version: 2 } as unknown as AgentStepOutcome['result'],
          },
        }),
      ],
    });
    render(<PlanCard plan={done} canDecide />);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    // The state tag and the step outcome both read Done.
    expect(screen.getAllByText('Done').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByLabelText('Test plan').textContent).toContain('✓');
  });
});

describe('ApprovalsScreen', () => {
  it('lists the seeded open plans and the expired one disabled', async () => {
    renderWithClient(<ApprovalsScreen />);
    expect(await screen.findByText('Update Website redesign amount')).toBeInTheDocument();
    expect(screen.getByText('Move SEO audit to Proposal')).toBeInTheDocument();
    const expired = screen.getByText('Old link suggestion').closest('article');
    expect(expired).not.toBeNull();
    expect(within(expired as HTMLElement).getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('approves an open plan', async () => {
    renderWithClient(<ApprovalsScreen />);
    const openPanel = () => document.getElementById('approvals-panel-open') as HTMLElement;
    const card = (await screen.findByText('Update Website redesign amount')).closest('article') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Approve' }));
    // A decided plan leaves the Open tab and lands in Decided.
    await waitFor(() =>
      expect(within(openPanel()).queryByText('Update Website redesign amount')).not.toBeInTheDocument(),
    );
    const decided = document.getElementById('approvals-panel-decided') as HTMLElement;
    const decidedCard = within(decided).getByText('Update Website redesign amount').closest('article') as HTMLElement;
    const tags = Array.from(decidedCard.querySelectorAll('.bc-tag')).map((el) => el.textContent);
    expect(tags).toContain('Done');
  });

  it('rejects a plan with a reason', async () => {
    renderWithClient(<ApprovalsScreen />);
    const openPanel = () => document.getElementById('approvals-panel-open') as HTMLElement;
    const card = (await screen.findByText('Move SEO audit to Proposal')).closest('article') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), {
      target: { value: 'Wrong stage for now.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject plan' }));
    await waitFor(() =>
      expect(within(openPanel()).queryByText('Move SEO audit to Proposal')).not.toBeInTheDocument(),
    );
    const decided = document.getElementById('approvals-panel-decided') as HTMLElement;
    const decidedCard = within(decided).getByText('Move SEO audit to Proposal').closest('article') as HTMLElement;
    const tags = Array.from(decidedCard.querySelectorAll('.bc-tag')).map((el) => el.textContent);
    expect(tags).toContain('Rejected');
    expect(within(decidedCard).getByText(/Wrong stage for now/)).toBeInTheDocument();
  });

  it('undoes a done plan after confirmation', async () => {
    renderWithClient(<ApprovalsScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Decided' }));
    const card = (await screen.findByText('Raise Spring email series budget')).closest('article') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Undo' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Undo plan' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Undo plan' }));
    await waitFor(() => {
      const tags = Array.from(card.querySelectorAll('.bc-tag')).map((el) => el.textContent);
      expect(tags).toContain('Undone');
    });
  });

  it('shows the empty state when no plans exist', async () => {
    server.use(http.get(/\/v1\/agent\/plans$/, () => json(envelope([]))));
    renderWithClient(<ApprovalsScreen />);
    expect(await screen.findByText('No plans waiting')).toBeInTheDocument();
  });

  it('shows an error and retries', async () => {
    server.use(http.get(/\/v1\/agent\/plans$/, () => apiError('INTERNAL', 'boom', 500)));
    renderWithClient(<ApprovalsScreen />);
    expect(await screen.findByText('We could not load the plans.')).toBeInTheDocument();
    server.resetHandlers();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Update Website redesign amount')).toBeInTheDocument();
  });
});

describe('OverviewScreen', () => {
  it('renders people, agent work, imports and recent activity', async () => {
    renderWithClient(<OverviewScreen />);
    const people = await screen.findByRole('region', { name: 'People' });
    expect(within(people).getByText('avery.sample@example.test')).toBeInTheDocument();
    expect(within(people).getByText('Owner')).toBeInTheDocument();
    const agent = screen.getByRole('region', { name: 'Agent work' });
    expect(within(agent).getByText('Plans waiting')).toBeInTheDocument();
    expect(within(agent).getByText('Steps run automatically')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Imports and records' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Recent activity' })).toBeInTheDocument();
    expect(screen.getByLabelText('Time range')).toBeInTheDocument();
  });
});

describe('AgentPanel', () => {
  it('shows one row per step type and the daily limit only for auto', async () => {
    renderWithClient(<AgentPanel />);
    expect(await screen.findByText('Add records')).toBeInTheDocument();
    expect(screen.getByText('Edit records')).toBeInTheDocument();
    expect(screen.getByText('Move deal stages')).toBeInTheDocument();
    expect(screen.getByText('Link records')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Daily limit/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Permission for Edit records'), { target: { value: 'auto' } });
    expect(await screen.findByLabelText('Daily limit for Edit records')).toBeInTheDocument();
  });

  it('saves the rules for an admin', async () => {
    renderWithClient(<AgentPanel />);
    fireEvent.change(await screen.findByLabelText('Permission for Edit records'), {
      target: { value: 'auto' },
    });
    fireEvent.change(await screen.findByLabelText('Daily limit for Edit records'), {
      target: { value: '50' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    expect(await screen.findByText('Rules saved.')).toBeInTheDocument();
  });

  it('is read-only for a non-admin', async () => {
    useViewerMembers();
    renderWithClient(<AgentPanel />);
    expect(await screen.findByText(/Only workspace admins can change these rules/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save rules' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Permission for Edit records')).toBeDisabled();
  });
});

describe('useAgentPendingCount', () => {
  it('returns the open plan count', async () => {
    const { result } = renderHook(() => useAgentPendingCount());
    await waitFor(() => expect(result.current).toBe(2));
  });
});

describe('AskScreen propose changes', () => {
  it('proposes a plan and shows it as a card', async () => {
    renderWithClient(<AskScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Propose changes' }));
    const form = await screen.findByRole('form', { name: 'Propose changes' });
    const box = within(form).getByLabelText(/What should the assistant change/);
    expect(within(form).getByText(/0 of 1000 characters/)).toBeInTheDocument();
    fireEvent.change(box, { target: { value: 'move the retainer deal to won' } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose changes' }));
    expect(await screen.findByText(/Assistant plan: move the retainer deal to won/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('says Sent to an approver without agent:execute', async () => {
    useViewerMembers();
    renderWithClient(<AskScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Propose changes' }));
    fireEvent.change(await screen.findByLabelText(/What should the assistant change/), {
      target: { value: 'add a contact' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Propose changes' }));
    expect(await screen.findByText('Sent to an approver.')).toBeInTheDocument();
  });

  it('explains when AI is turned off', async () => {
    server.use(http.post(/\/v1\/assistant\/plan$/, () => apiError('AI_DISABLED', 'off', 403)));
    renderWithClient(<AskScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Propose changes' }));
    fireEvent.change(await screen.findByLabelText(/What should the assistant change/), {
      target: { value: 'move a deal' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Propose changes' }));
    expect(await screen.findByText(/AI is turned off for this workspace/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Settings, AI tab/ })).toHaveAttribute(
      'href',
      '/settings?tab=ai',
    );
  });

  it('explains when the assistant is not set up', async () => {
    server.use(http.post(/\/v1\/assistant\/plan$/, () => apiError('NOT_CONFIGURED', 'missing', 503)));
    renderWithClient(<AskScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Propose changes' }));
    fireEvent.change(await screen.findByLabelText(/What should the assistant change/), {
      target: { value: 'move a deal' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Propose changes' }));
    expect(await screen.findByText(/not set up yet/)).toBeInTheDocument();
  });

  it('explains when the assistant cannot make a valid plan', async () => {
    server.use(http.post(/\/v1\/assistant\/plan$/, () => apiError('VALIDATION_ERROR', 'bad', 422)));
    renderWithClient(<AskScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Propose changes' }));
    fireEvent.change(await screen.findByLabelText(/What should the assistant change/), {
      target: { value: 'move a deal' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Propose changes' }));
    expect(await screen.findByText(/could not make a valid plan/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was changed/)).toBeInTheDocument();
  });
});
