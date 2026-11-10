// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { HistoryTab } from '../src/components/record/HistoryTab.tsx';
import { resetArchivedObjects } from '../src/lib/screens/archived.ts';
import { resetRecordMocks } from '../src/mocks/handlers-record.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { server } from '../src/mocks/node.ts';
import type { ObjectHistoryEntry } from '../src/lib/record/types.ts';
import {
  CONTACT_TYPE_ID,
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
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
  window.localStorage.clear();
});
afterEach(() => {
  server.resetHandlers();
});

function entry(partial: Partial<ObjectHistoryEntry> & Pick<ObjectHistoryEntry, 'version' | 'change'>): ObjectHistoryEntry {
  return {
    actor_id: null,
    created_at: '2026-11-01T10:00:00.000Z',
    changes: [],
    ...partial,
  };
}

describe('record history sentences', () => {
  it('renders plain words for every change kind and the incomplete note', async () => {
    const longValue = 'x'.repeat(120);
    const entries: ObjectHistoryEntry[] = [
      entry({
        version: 6,
        change: 'updated',
        actor_id: 'principal-1',
        created_at: '2026-11-06T10:00:00.000Z',
        changes: [{ field: 'email', before: 'a@example.com', after: 'b@example.com' }],
      }),
      entry({
        version: 5,
        change: 'updated',
        actor_id: '12345678-1234-1234-1234-123456789012',
        created_at: '2026-11-05T10:00:00.000Z',
        changes: [
          { field: 'notes', before: null, after: longValue },
          { field: 'phone', before: '1', after: '2' },
        ],
      }),
      entry({
        version: 4,
        change: 'archived',
        actor_id: '12345678-1234-1234-1234-123456789012',
        created_at: '2026-11-04T10:00:00.000Z',
      }),
      entry({
        version: 3,
        change: 'restored',
        actor_id: '12345678-1234-1234-1234-123456789012',
        created_at: '2026-11-03T10:00:00.000Z',
      }),
      entry({
        version: 2,
        change: 'created',
        actor_id: 'principal-1',
        created_at: '2026-11-02T10:00:00.000Z',
        changes: [
          { field: 'name', before: null, after: 'Ada Lovelace' },
          { field: 'email', before: null, after: 'a@example.com' },
        ],
      }),
      entry({
        version: 1,
        change: 'snapshot',
        created_at: '2026-11-01T10:00:00.000Z',
        changes: [{ field: 'name', before: null, after: 'Old name' }],
      }),
    ];
    server.use(
      http.get(/\/v1\/objects\/[^/]+\/history$/, () =>
        HttpResponse.json(
          { data: { object_id: 'obj-history', entries, complete: false }, meta: { request_id: 'history-1' } },
          { status: 200 },
        ),
      ),
    );

    renderWithClient(<HistoryTab objectId="obj-history" currentPrincipalId="principal-1" />);

    expect(await screen.findByText('Changed 2 fields')).toBeInTheDocument();
    const firstItem = screen.getAllByRole('listitem')[0];
    expect(firstItem).toHaveTextContent('Changed Email from a@example.com to b@example.com');
    expect(screen.getByText('Archived')).toBeInTheDocument();
    expect(screen.getByText('Restored')).toBeInTheDocument();
    expect(screen.getByText('Created with 2 fields')).toBeInTheDocument();
    expect(screen.getByText('Current values recorded')).toBeInTheDocument();
    const stack = screen.getByText('Changes before November 2026 were not recorded.').parentElement as HTMLElement;
    expect(stack).toHaveTextContent('You');
    expect(stack).toHaveTextContent('Teammate 12345678');
    expect(stack).toHaveTextContent('System');

    expect(screen.queryByText(/x{100}/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(await screen.findByText(/x{100}/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument();
  });

  it('records mock PATCH edits and archive state in history', async () => {
    const record = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await apiPatch(`/v1/objects/${record.id}`, {
      expected_version: record.version,
      patch: { name: 'Ada Byron' },
    });

    const historyResponse = await apiGet(`/v1/objects/${record.id}/history?limit=50`);
    expect(historyResponse.status).toBe(200);
    const history = (await historyResponse.json()) as {
      data: { complete: boolean; entries: { change: string; changes: { field: string; after: unknown }[] }[] };
    };
    expect(history.data.complete).toBe(true);
    expect(history.data.entries[0]?.change).toBe('updated');
    expect(history.data.entries[0]?.changes).toEqual([
      { field: 'name', before: 'Ada Lovelace', after: 'Ada Byron' },
    ]);
    expect(history.data.entries[1]?.change).toBe('created');
    expect(history.data.entries[1]?.changes.map((change) => change.field)).toEqual(['email', 'name']);

    await apiDelete(`/v1/objects/${record.id}`, { expected_version: record.version + 1 });
    const archived = (await (await apiGet(`/v1/objects/${record.id}/history`)).json()) as {
      data: { entries: { change: string; changes: unknown[] }[] };
    };
    expect(archived.data.entries[0]?.change).toBe('archived');
    expect(archived.data.entries[0]?.changes).toEqual([]);

    await apiPost(`/v1/objects/${record.id}/restore`, {});
    const restored = (await (await apiGet(`/v1/objects/${record.id}/history`)).json()) as {
      data: { entries: { change: string; changes: unknown[] }[] };
    };
    expect(restored.data.entries[0]?.change).toBe('restored');
    expect(restored.data.entries[0]?.changes).toEqual([]);
  });
});
