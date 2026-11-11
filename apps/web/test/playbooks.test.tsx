// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaybookRunCard } from '../src/components/playbooks/PlaybookRunCard.tsx';
import { PlaybooksScreen } from '../src/components/playbooks/PlaybooksScreen.tsx';
import { PlaybooksTab } from '../src/components/record/PlaybooksTab.tsx';
import type { Playbook, PlaybookRun, PlaybookRunStep } from '../src/lib/playbooks.ts';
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
  usePathname: () => '/playbooks',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  window.sessionStorage.clear();
});
afterEach(() => server.resetHandlers());

function step(partial: Partial<PlaybookRunStep> & Pick<PlaybookRunStep, 'title'>): PlaybookRunStep {
  return { done: false, done_by: null, done_at: null, ...partial };
}

function run(partial: Partial<PlaybookRun> & Pick<PlaybookRun, 'id' | 'playbook_title'>): PlaybookRun {
  return {
    playbook_id: '22222222-2222-4222-8222-222222222222',
    playbook_key: 'welcome',
    object_id: '33333333-3333-4333-8333-333333333333',
    object_label: 'Ada Lovelace',
    object_type: 'contact',
    state: 'OPEN',
    steps: [step({ title: 'Send intro email' }), step({ title: 'Book a call' })],
    started_by: '11111111-1111-4111-8111-111111111111',
    started_at: new Date().toISOString(),
    finished_at: null,
    due_at: null,
    ...partial,
  };
}

function playbook(partial: Partial<Playbook> & Pick<Playbook, 'id' | 'title'>): Playbook {
  return {
    key: 'custom-one',
    description: '',
    applies_to: null,
    steps: [{ title: 'Do the thing' }],
    source: 'custom',
    archived: false,
    open_runs: 0,
    ...partial,
  };
}

function renderWithClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

describe('PlaybookRunCard', () => {
  it('ticks a step optimistically and rolls back when the API fails', async () => {
    server.use(
      http.patch(/\/v1\/playbook-runs\/[^/]+\/steps\/\d+$/, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'The tick did not save.', request_id: 'r1' } },
          { status: 500 },
        ),
      ),
    );
    const target = run({
      id: '44444444-4444-4444-8444-444444444444',
      playbook_title: 'Test playbook',
    });
    renderWithClient(<ul><PlaybookRunCard run={target} /></ul>);

    const checkbox = screen.getByRole('checkbox', { name: /Send intro email/ });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    // Optimistic tick shows before the failure lands.
    await waitFor(() => expect(checkbox).not.toBeChecked());
    expect(await screen.findByRole('alert')).toHaveTextContent('did not save');
  });

  it('ticks a step and shows the saved state on success', async () => {
    // Seed a real run through the mock so the PATCH handler accepts it.
    const headers = {
      'content-type': 'application/json',
      'X-Workspace-ID': 'mock-workspace',
      'Idempotency-Key': crypto.randomUUID(),
    };
    const created = await fetch('/v1/playbooks', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        key: 'test-playbook',
        title: 'Test playbook',
        applies_to: null,
        steps: [{ title: 'First' }, { title: 'Second' }],
      }),
    });
    expect(created.ok).toBe(true);
    const { data: book } = (await created.json()) as { data: Playbook };
    const started = await fetch(`/v1/playbooks/${book.id}/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ object_id: 'seed-company-harbor' }),
    });
    expect(started.ok).toBe(true);
    const { data: startedRun } = (await started.json()) as { data: PlaybookRun };

    const onChanged = vi.fn();
    renderWithClient(<ul><PlaybookRunCard run={startedRun} onChanged={onChanged} /></ul>);
    const checkbox = screen.getByRole('checkbox', { name: 'First' });
    fireEvent.click(checkbox);
    await waitFor(() => expect(checkbox).toBeChecked());
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.getByText('1 of 2 steps done')).toBeInTheDocument();
  });
});

describe('PlaybooksScreen library', () => {
  it('installs the twelve starter playbooks for an admin', async () => {
    renderWithClient(<PlaybooksScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
    const install = await screen.findByRole('button', { name: 'Install starter playbooks' });
    fireEvent.click(install);
    expect(await screen.findByText('Respond to a new lead')).toBeInTheDocument();
    // All twelve starters land and the install button goes away.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Install starter playbooks' })).not.toBeInTheDocument();
    });
    const cards = document.querySelectorAll('ul[aria-label="Playbook library"] > li');
    expect(cards).toHaveLength(12);
  });

  it('adds a playbook through the dialog', async () => {
    renderWithClient(<PlaybooksScreen />);
    fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add playbook' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Title/i), {
      target: { value: 'Weekly follow-up' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Steps/i), {
      target: { value: 'Check replies\nSend recap' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Add playbook|Create|Save/ }));
    expect(await screen.findByText('Weekly follow-up')).toBeInTheDocument();
    expect(screen.getByText(/2 steps/)).toBeInTheDocument();
  });
});

describe('PlaybooksTab', () => {
  it('lists runs on the record and filters the start picker by type', async () => {
    const target = run({
      id: '55555555-5555-4555-8555-555555555555',
      playbook_title: 'Contact welcome',
      object_id: '33333333-3333-4333-8333-333333333333',
    });
    server.use(
      http.get(/\/v1\/playbook-runs$/, () =>
        HttpResponse.json({
          data: [target],
          meta: { request_id: 'r1', next_cursor: null },
        }),
      ),
      http.get(/\/v1\/playbooks$/, () =>
        HttpResponse.json({
          data: [
            playbook({ id: 'pb-1', title: 'Contact only', applies_to: 'contact' }),
            playbook({ id: 'pb-2', title: 'Deal only', applies_to: 'deal' }),
            playbook({ id: 'pb-3', title: 'Any record', applies_to: null }),
          ],
          meta: { request_id: 'r1' },
        }),
      ),
    );
    renderWithClient(<PlaybooksTab objectId={target.object_id} typeKey="contact" />);
    expect(await screen.findByText('Contact welcome')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ada Lovelace' })).toHaveAttribute(
      'href',
      `/workspace?record=${target.object_id}`,
    );

    const select = await screen.findByLabelText(/Start a playbook/i);
    const options = within(select).getAllByRole('option').map((o) => o.textContent);
    expect(options).toContain('Contact only');
    expect(options).toContain('Any record');
    expect(options).not.toContain('Deal only');
  });
});
