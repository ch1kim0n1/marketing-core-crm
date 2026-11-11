// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/auth/navigation.ts', () => ({ goTo: vi.fn() }));
import { goTo } from '../src/lib/auth/navigation.ts';

import { AiPanel } from '../src/components/settings/AiPanel.tsx';
import { CustomFieldsPanel } from '../src/components/settings/CustomFieldsPanel.tsx';
import { MembersPanel } from '../src/components/settings/MembersPanel.tsx';
import { WorkspacePanel } from '../src/components/settings/WorkspacePanel.tsx';
import { createCustomField, updateCustomField } from '../src/lib/integrations/api.ts';
import { listWorkspaceRoles } from '../src/lib/workspace.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { resetIntegrationMocks } from '../src/mocks/handlers-integrations.ts';
import { resetWorkspaceMocks } from '../src/mocks/handlers-workspace.ts';

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const MEMBER_EMAIL = 'avery.sample@example.test';
const ADMIN_EMAIL = 'casey.example@example.test';

async function roleIdFor(name: string): Promise<string> {
  const roles = await listWorkspaceRoles();
  const role = roles.find((item) => item.name === name);
  if (!role) throw new Error(`missing role ${name}`);
  return role.id;
}

function memberRow(email: string): HTMLElement {
  const cell = screen.getByText(email);
  const row = cell.closest('tr');
  if (!row) throw new Error(`no row for ${email}`);
  return row as HTMLElement;
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  resetIntegrationMocks();
  resetWorkspaceMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
});
afterEach(() => {
  server.resetHandlers();
  vi.clearAllMocks();
});

describe('MembersPanel', () => {
  it('lists members with email, role and join date', async () => {
    renderWithClient(<MembersPanel />);
    expect(await screen.findByText(MEMBER_EMAIL)).toBeInTheDocument();
    expect(screen.getByText(ADMIN_EMAIL)).toBeInTheDocument();
    expect(screen.getByText('Joined')).toBeInTheDocument();
    expect(screen.getAllByText('Member').length).toBeGreaterThan(0);
  });

  it('changes a member role through the select', async () => {
    const viewerId = await roleIdFor('viewer');
    renderWithClient(<MembersPanel />);
    await screen.findByText(MEMBER_EMAIL);

    const select = within(memberRow(MEMBER_EMAIL)).getByLabelText(`Role for ${MEMBER_EMAIL}`);
    fireEvent.change(select, { target: { value: viewerId } });

    await waitFor(() => expect(select).toHaveValue(viewerId));
    expect(within(memberRow(MEMBER_EMAIL)).getByText('See records')).toBeInTheDocument();
  });

  it('confirms removal by name and reports revoked keys and webhooks', async () => {
    renderWithClient(<MembersPanel />);
    await screen.findByText(MEMBER_EMAIL);

    fireEvent.click(within(memberRow(MEMBER_EMAIL)).getByRole('button', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(
        new RegExp(`Remove ${MEMBER_EMAIL.replace('.', '\\.')} from this workspace\\? Their API keys and webhooks stop working`),
      ),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: `Remove ${MEMBER_EMAIL}` }));

    expect(
      await screen.findByText(`Removed ${MEMBER_EMAIL}. 0 API keys and 0 webhooks were turned off.`),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(MEMBER_EMAIL)).not.toBeInTheDocument());
  });

  it('creates an invite, shows the link once and revokes it', async () => {
    renderWithClient(<MembersPanel />);
    await screen.findByText(MEMBER_EMAIL);

    fireEvent.change(screen.getByLabelText('Email address'), {
      target: { value: 'new.person@example.test' },
    });
    fireEvent.change(screen.getByLabelText('Invitation role'), { target: { value: await roleIdFor('member') } });
    fireEvent.click(screen.getByRole('button', { name: 'Create invite link' }));

    const linkBox = await screen.findByRole('region', { name: 'Invitation link' });
    expect(
      within(linkBox).getByText(
        'We do not send email. Copy this link and send it yourself. It works once and expires in 7 days.',
      ),
    ).toBeInTheDocument();
    const linkInput = within(linkBox).getByLabelText('Invitation link') as HTMLInputElement;
    expect(linkInput.value).toContain('/invite#token=bci_');
    expect(within(linkBox).getByRole('button', { name: 'Copy invitation link' })).toBeInTheDocument();

    // The link is shown once: dismissing it does not bring it back.
    fireEvent.click(within(linkBox).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Invitation link' })).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue(/bci_/)).not.toBeInTheDocument();

    // The pending list shows the invite and revoke removes it.
    const pending = await screen.findByRole('region', { name: 'Pending invitations' });
    expect(within(pending).getByText('new.person@example.test')).toBeInTheDocument();
    fireEvent.click(within(pending).getByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke link' }));
    await waitFor(() => expect(screen.queryByText('new.person@example.test')).not.toBeInTheDocument());
  });
});

describe('AiPanel', () => {
  it('toggles the assistant setting off and on', async () => {
    renderWithClient(<AiPanel />);
    const toggle = await screen.findByRole('checkbox', {
      name: /Let the assistant answer questions/,
    });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
  });

  it('requires the provider terms checkbox before saving a key', async () => {
    renderWithClient(<AiPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Set a key' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/^API key$/), {
      target: { value: 'sk-consent-test-key-1234567890' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save key' }));
    expect(
      await within(dialog).findByText('Confirm your provider terms before saving the key.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('Using your key ending in 7890')).toBeInTheDocument();
  });
});

describe('WorkspacePanel', () => {
  it('shows the workspace name and retention facts in plain words', async () => {
    renderWithClient(<WorkspacePanel />);
    expect(await screen.findByText('Workspace id: mock-workspace')).toBeInTheDocument();
    expect(screen.getByText('Uploaded files are kept for 30 days, then removed.')).toBeInTheDocument();
    expect(screen.getByText('The activity log is kept for 365 days.')).toBeInTheDocument();
    expect(
      screen.getByText('When a workspace is deleted, its data is removed after 30 days.'),
    ).toBeInTheDocument();
    expect(screen.getByText('2 uploaded files are waiting to be removed.')).toBeInTheDocument();
  });

  it('only deletes after the exact workspace name is typed', async () => {
    renderWithClient(<WorkspacePanel />);
    await screen.findByText('Workspace id: mock-workspace');

    fireEvent.click(screen.getByRole('button', { name: 'Delete workspace' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Delete workspace' });
    expect(confirm).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/Type the workspace name/), {
      target: { value: 'workspace' },
    });
    expect(confirm).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/Type the workspace name/), {
      target: { value: 'Workspace' },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    await waitFor(() => expect(goTo).toHaveBeenCalledWith('/'));
    // The workspace is gone for later calls.
    const retention = await fetch('http://localhost/v1/workspace/retention', {
      headers: { 'X-Workspace-ID': 'mock-workspace' },
    });
    expect(retention.status).toBe(404);
  });
});

describe('CustomFieldsPanel rename and archive', () => {
  it('renames a field inline', async () => {
    await createCustomField({ type: 'contact', key: 'plan_tier', label: 'Plan tier', kind: 'text' });
    renderWithClient(<CustomFieldsPanel />);
    await screen.findByText('Plan tier');

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByLabelText('New name for Plan tier');
    fireEvent.change(input, { target: { value: 'Plan level' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Plan level')).toBeInTheDocument();
    expect(screen.queryByText('Plan tier')).not.toBeInTheDocument();
    expect(screen.getByText('cf_plan_tier')).toBeInTheDocument();
  });

  it('archives a field into the dimmed group and restores it', async () => {
    await createCustomField({ type: 'contact', key: 'renewal_date', label: 'Renewal date', kind: 'date' });
    renderWithClient(<CustomFieldsPanel />);
    await screen.findByText('Renewal date');

    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

    const archivedSection = await screen.findByRole('region', { name: 'Archived fields' });
    expect(within(archivedSection).getByText('Renewal date')).toBeInTheDocument();
    expect(within(archivedSection).getByRole('button', { name: 'Restore' })).toBeInTheDocument();

    fireEvent.click(within(archivedSection).getByRole('button', { name: 'Restore' }));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Archived fields' })).not.toBeInTheDocument(),
    );
    expect(await screen.findByText('Renewal date')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument();
  });

  it('sends the PATCH contract shape for label and archived', async () => {
    await createCustomField({ type: 'contact', key: 'account_owner', label: 'Account owner', kind: 'text' });
    const seen: { url: string; body: unknown }[] = [];
    server.use(
      http.patch(/\/v1\/custom-fields\/[^/]+\/[^/]+$/, async ({ request }) => {
        seen.push({ url: request.url, body: await request.json() });
        return HttpResponse.json(
          { data: { property: 'cf_account_owner', label: 'Owner name', kind: 'text', archived: true }, meta: { request_id: 'r1' } },
          { status: 200 },
        );
      }),
    );
    await updateCustomField('contact', 'account_owner', { archived: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toContain('/v1/custom-fields/contact/account_owner');
    expect(seen[0]?.body).toEqual({ archived: true });
  });
});
