// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DetailsTab } from '../src/components/record/DetailsTab.tsx';
import { RecordPanel } from '../src/components/record/RecordPanel.tsx';
import { resetArchivedObjects } from '../src/lib/screens/archived.ts';
import { resetIntegrationMocks } from '../src/mocks/handlers-integrations.ts';
import { resetRecordMocks } from '../src/mocks/handlers-record.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { server } from '../src/mocks/node.ts';
import {
  CONTACT_TYPE_ID,
  apiPatch,
  createCustomField,
  createObject,
  renderWithClient,
} from './record-test-utils.tsx';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  sessionStorage.clear();
  resetMockState();
  resetArchivedObjects();
  resetRecordMocks();
  resetIntegrationMocks();
  window.localStorage.clear();
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});

describe('record details custom fields', () => {
  it('renders an input for every kind and saves with expected_version', async () => {
    const record = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await createCustomField('contact', 'favorite_drink', 'Favorite drink', 'text');
    await createCustomField('contact', 'lifetime_value', 'Lifetime value', 'number');
    await createCustomField('contact', 'renewal_date', 'Renewal date', 'date');
    await createCustomField('contact', 'newsletter', 'Newsletter', 'boolean');
    await createCustomField('contact', 'tier', 'Tier', 'select', ['gold', 'silver']);

    let patchBody: unknown;
    server.use(
      http.patch(/\/v1\/objects\/[^/]+$/, async ({ request }) => {
        patchBody = await request.json();
        const patch = (patchBody as { patch?: Record<string, unknown> }).patch ?? {};
        return HttpResponse.json(
          {
            data: {
              ...record,
              version: record.version + 1,
              data: { ...record.data, ...patch },
              updated_at: new Date().toISOString(),
            },
            meta: { request_id: 'record-patch' },
          },
          { status: 200 },
        );
      }),
    );

    const onRecordUpdated = vi.fn();
    renderWithClient(
      <DetailsTab
        record={record}
        typeKey="contact"
        fields={[
          { key: 'name', label: 'Name' },
          { key: 'email', label: 'Email' },
        ]}
        onRecordUpdated={onRecordUpdated}
        onRefreshRecord={vi.fn()}
      />,
    );

    expect(await screen.findByLabelText('Favorite drink')).toHaveAttribute('type', 'text');
    expect(screen.getByLabelText('Lifetime value')).toHaveAttribute('type', 'number');
    expect(screen.getByLabelText('Renewal date')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Newsletter')).toHaveAttribute('type', 'checkbox');
    expect(screen.getByLabelText('Tier').tagName).toBe('SELECT');

    fireEvent.change(screen.getByLabelText('Favorite drink'), { target: { value: 'Tea' } });
    fireEvent.change(screen.getByLabelText('Lifetime value'), { target: { value: '42' } });
    fireEvent.change(screen.getByLabelText('Renewal date'), { target: { value: '2026-01-02' } });
    fireEvent.click(screen.getByLabelText('Newsletter'));
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'gold' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(onRecordUpdated).toHaveBeenCalledTimes(1));
    const sent = patchBody as { expected_version?: number; patch?: Record<string, unknown> };
    expect(sent.expected_version).toBe(record.version);
    expect(sent.patch).toEqual({
      cf_favorite_drink: 'Tea',
      cf_lifetime_value: 42,
      cf_renewal_date: '2026-01-02',
      cf_newsletter: true,
      cf_tier: 'gold',
    });
  });

  it('shows a version conflict and reapplies on the latest version', async () => {
    const record = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace' });
    await createCustomField('contact', 'note', 'Note', 'text');
    const current = {
      ...record,
      version: record.version + 1,
      data: { ...record.data, cf_note: 'Someone else' },
      updated_at: new Date().toISOString(),
    };
    const calls: { expected_version?: number; patch?: Record<string, unknown> }[] = [];
    server.use(
      http.patch(/\/v1\/objects\/[^/]+$/, async ({ request }) => {
        const body = (await request.json()) as { expected_version?: number; patch?: Record<string, unknown> };
        calls.push(body);
        if (calls.length === 1) {
          return HttpResponse.json(
            {
              error: {
                code: 'VERSION_CONFLICT',
                message: 'Someone else changed this record.',
                request_id: 'conflict-1',
                details: [{ path: 'expected_version', reason: 'The record version is stale.', current }],
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json(
          {
            data: {
              ...current,
              version: current.version + 1,
              data: { ...current.data, ...(body.patch ?? {}) },
            },
            meta: { request_id: 'patch-ok' },
          },
          { status: 200 },
        );
      }),
    );

    const onRecordUpdated = vi.fn();
    renderWithClient(
      <DetailsTab
        record={record}
        typeKey="contact"
        fields={[{ key: 'name', label: 'Name' }]}
        onRecordUpdated={onRecordUpdated}
        onRefreshRecord={vi.fn()}
      />,
    );

    fireEvent.change(await screen.findByLabelText('Note'), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText('Someone else changed this record.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reapply my changes' }));

    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]?.expected_version).toBe(record.version);
    expect(calls[1]?.expected_version).toBe(current.version);
    expect(calls[1]?.patch).toEqual({ cf_note: 'Mine' });
  });

  it('hides archived fields from the form and keeps stored values read only', async () => {
    const record = await createObject(CONTACT_TYPE_ID, {
      name: 'Ada Lovelace',
      cf_old_note: 'kept value',
    });
    await createCustomField('contact', 'old_note', 'Old note', 'text');
    await createCustomField('contact', 'current_note', 'Current note', 'text');
    const archive = await apiPatch('/v1/custom-fields/contact/old_note', { archived: true });
    expect(archive.status).toBe(200);

    renderWithClient(
      <DetailsTab
        record={record}
        typeKey="contact"
        fields={[{ key: 'name', label: 'Name' }]}
        onRecordUpdated={vi.fn()}
        onRefreshRecord={vi.fn()}
      />,
    );

    expect(await screen.findByLabelText('Current note')).toBeInTheDocument();
    expect(screen.queryByLabelText('Old note')).not.toBeInTheDocument();
    expect(screen.getByText('Archived fields are read only.')).toBeInTheDocument();
    expect(screen.getByText('kept value')).toBeInTheDocument();
  });

  it('moves between tabs with arrow keys', async () => {
    const record = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace' });
    renderWithClient(
      <RecordPanel
        record={record}
        typeKey="contact"
        typeLabel="Contact"
        title="Ada Lovelace"
        fields={[{ key: 'name', label: 'Name' }]}
        onClose={vi.fn()}
        onOpenRecord={vi.fn()}
        onRecordUpdated={vi.fn()}
        onRefreshRecord={vi.fn()}
      />,
    );

    const details = await screen.findByRole('tab', { name: 'Details' });
    details.focus();
    fireEvent.keyDown(details, { key: 'ArrowRight' });

    const history = screen.getByRole('tab', { name: 'History' });
    expect(history).toHaveAttribute('aria-selected', 'true');
    expect(history).toHaveFocus();

    fireEvent.keyDown(history, { key: 'ArrowLeft' });
    expect(details).toHaveAttribute('aria-selected', 'true');
    expect(details).toHaveFocus();
  });
});
