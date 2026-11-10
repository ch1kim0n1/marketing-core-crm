// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  auditSentence,
  capabilityWords,
  capabilitiesText,
  exportStateHint,
  exportStateLabel,
  type AuditEventRow,
} from '../src/lib/settings.ts';
import { SettingsScreen } from '../src/components/SettingsScreen.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

function renderScreen() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SettingsScreen />
    </QueryClientProvider>,
  );
}

function auditRow(partial: Partial<AuditEventRow>): AuditEventRow {
  return {
    id: 'evt-1',
    capability: 'object:create',
    target_type: 'contact',
    target_id: 'rec-1',
    request_id: 'req-1',
    outcome: 'success',
    created_at: '2026-11-01T12:00:00.000Z',
    ...partial,
  };
}

describe('capabilityWords', () => {
  it('maps known capabilities to plain words', () => {
    expect(capabilityWords('*')).toBe('Everything');
    expect(capabilityWords('object:read')).toBe('See records');
    expect(capabilityWords('object:create')).toBe('Add records');
    expect(capabilityWords('object:update')).toBe('Edit records');
    expect(capabilityWords('object:archive')).toBe('Remove records');
    expect(capabilityWords('relation:create')).toBe('Link records');
    expect(capabilityWords('import:create')).toBe('Start imports');
    expect(capabilityWords('import:approve')).toBe('Approve imports');
    expect(capabilityWords('import:execute')).toBe('Run imports');
    expect(capabilityWords('audit:read')).toBe('See the activity log');
    expect(capabilityWords('schema:write')).toBe('Change the data model');
    expect(capabilityWords('agent:plan')).toBe('Use the assistant tools');
    expect(capabilityWords('agent:execute')).toBe('Use the assistant tools');
  });

  it('shows unknown capabilities as they arrive', () => {
    expect(capabilityWords('billing:refund')).toBe('billing:refund');
    expect(capabilitiesText(['object:read', 'billing:refund'])).toBe('See records, billing:refund');
    expect(capabilitiesText([])).toBe('—');
  });
});

describe('export labels', () => {
  it('names every export state in plain words', () => {
    expect(exportStateLabel('QUEUED')).toBe('Waiting to start');
    expect(exportStateLabel('RUNNING')).toBe('Building your export');
    expect(exportStateLabel('READY')).toBe('Ready to download');
    expect(exportStateLabel('FAILED')).toBe('The export failed');
    expect(exportStateLabel('EXPIRED')).toBe('This export link has expired');
    for (const state of ['QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED']) {
      expect(exportStateHint(state).length).toBeGreaterThan(0);
    }
  });
});

describe('auditSentence', () => {
  it('describes object and workspace events in plain words', () => {
    expect(auditSentence(auditRow({}))).toBe('Created a contact');
    expect(auditSentence(auditRow({ capability: 'object:update', target_type: 'deal' }))).toBe(
      'Updated a deal',
    );
    expect(auditSentence(auditRow({ capability: 'object:archive', target_type: 'company' }))).toBe(
      'Removed a company',
    );
    expect(auditSentence(auditRow({ capability: 'import:execute', target_type: 'import' }))).toBe(
      'Ran an import',
    );
    expect(auditSentence(auditRow({ capability: 'relation:create', target_type: 'relation' }))).toBe(
      'Linked two records',
    );
  });

  it('marks denied and failed outcomes', () => {
    expect(auditSentence(auditRow({ outcome: 'denied' }))).toBe('Created a contact (not allowed)');
    expect(auditSentence(auditRow({ outcome: 'failure' }))).toBe('Created a contact (failed)');
  });
});

describe('SettingsScreen tabs', () => {
  it('moves between tabs with the arrow keys', () => {
    renderScreen();
    const exportTab = screen.getByRole('tab', { name: 'Export' });
    exportTab.focus();
    fireEvent.keyDown(exportTab, { key: 'ArrowRight' });

    const teamTab = screen.getByRole('tab', { name: 'Team and access' });
    expect(teamTab).toHaveAttribute('aria-selected', 'true');
    expect(teamTab).toHaveFocus();

    fireEvent.keyDown(teamTab, { key: 'End' });
    const aiKeyTab = screen.getByRole('tab', { name: 'AI provider key' });
    expect(aiKeyTab).toHaveAttribute('aria-selected', 'true');
    expect(aiKeyTab).toHaveFocus();

    fireEvent.keyDown(aiKeyTab, { key: 'ArrowRight' });
    expect(exportTab).toHaveAttribute('aria-selected', 'true');
    expect(exportTab).toHaveFocus();
  });
});

describe('Export tab', () => {
  it('runs an export from queued through running to ready', async () => {
    renderScreen();
    fireEvent.click(screen.getByRole('button', { name: 'Start export' }));

    expect(await screen.findByText('Waiting to start')).toBeInTheDocument();
    expect(
      await screen.findByText('Building your export', {}, { timeout: 8000 }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText('Ready to download', {}, { timeout: 8000 }),
    ).toBeInTheDocument();

    const download = screen.getByRole('link', { name: 'Download export' });
    expect(download.getAttribute('href')).toContain('/download');
    expect(screen.getByText(/Checksum:/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy checksum' })).toBeInTheDocument();
    expect(screen.getByText(/The download link expires/)).toBeInTheDocument();
  }, 20000);

  it('shows the failed state with a retry path', async () => {
    server.use(
      http.get(/\/v1\/exports\/[^/]+$/, () =>
        HttpResponse.json({
          data: {
            id: 'export-fail',
            state: 'FAILED',
            download_url: null,
            checksum_sha256: null,
            expires_at: null,
          },
        }),
      ),
    );
    renderScreen();
    fireEvent.click(screen.getByRole('button', { name: 'Start export' }));

    expect(await screen.findByText('The export failed', {}, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a new export' })).toBeInTheDocument();
  }, 20000);

  it('shows the expired state', async () => {
    server.use(
      http.get(/\/v1\/exports\/[^/]+$/, () =>
        HttpResponse.json({
          data: {
            id: 'export-old',
            state: 'EXPIRED',
            download_url: null,
            checksum_sha256: 'abc123',
            expires_at: '2026-11-01T00:00:00.000Z',
          },
        }),
      ),
    );
    renderScreen();
    fireEvent.click(screen.getByRole('button', { name: 'Start export' }));

    expect(
      await screen.findByText('This export link has expired', {}, { timeout: 8000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a new export' })).toBeInTheDocument();
  }, 20000);
});

describe('Team and access tab', () => {
  it('shows roles and plain-word capabilities without identity data', async () => {
    renderScreen();
    fireEvent.click(screen.getByRole('tab', { name: 'Team and access' }));

    const panel = document.getElementById('settings-panel-team');
    expect(panel).not.toBeNull();
    await within(panel as HTMLElement).findByText('Everything');

    expect(within(panel as HTMLElement).getByText('See records')).toBeInTheDocument();
    expect(within(panel as HTMLElement).getByText('Owner')).toBeInTheDocument();
    expect(within(panel as HTMLElement).getByText('Member')).toBeInTheDocument();
    expect(within(panel as HTMLElement).getByText('Viewer')).toBeInTheDocument();
    expect(
      within(panel as HTMLElement).getByText('Roles are managed by the workspace owner for now.'),
    ).toBeInTheDocument();
    // Principal ids are pseudonymous; the fixture values must not render.
    expect(within(panel as HTMLElement).queryByText(/5f0c1a2e/)).not.toBeInTheDocument();
  });
});

describe('Activity log tab', () => {
  it('pages through events with Load more', async () => {
    renderScreen();
    fireEvent.click(screen.getByRole('tab', { name: 'Activity log' }));

    const panel = document.getElementById('settings-panel-activity') as HTMLElement;
    await within(panel).findByText('Showing 25 events');
    expect(within(panel).getAllByRole('row').length).toBeGreaterThan(25);
    expect(within(panel).getAllByText('Created a contact').length).toBeGreaterThan(0);

    fireEvent.click(within(panel).getByRole('button', { name: 'Load more' }));
    await within(panel).findByText('Showing 50 events');
  });
});
