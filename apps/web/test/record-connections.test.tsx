// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionsTab } from '../src/components/record/ConnectionsTab.tsx';
import { resetArchivedObjects } from '../src/lib/screens/archived.ts';
import { resetIntegrationMocks } from '../src/mocks/handlers-integrations.ts';
import { resetRecordMocks } from '../src/mocks/handlers-record.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { server } from '../src/mocks/node.ts';
import {
  COMPANY_TYPE_ID,
  CONTACT_COMPANY_RELATION_TYPE_ID,
  CONTACT_TYPE_ID,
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
  resetIntegrationMocks();
  window.localStorage.clear();
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});

describe('record connections graph', () => {
  it('renders graph buttons and the plain list fallback', async () => {
    const contact = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace', email: 'ada@example.com' });
    const company = await createObject(COMPANY_TYPE_ID, {
      name: 'Harbor Coffee Roasters',
      domain: 'harborcoffee.example.com',
    });
    const relation = await apiPost('/v1/relations', {
      relation_type_id: CONTACT_COMPANY_RELATION_TYPE_ID,
      source_id: contact.id,
      target_id: company.id,
    });
    expect(relation.status).toBe(200);

    const onOpenRecord = vi.fn();
    renderWithClient(<ConnectionsTab objectId={contact.id} onOpenRecord={onOpenRecord} />);

    const root = await screen.findByRole('button', { name: 'This record: Ada Lovelace' });
    const linked = screen.getByRole('button', { name: 'Open Harbor Coffee Roasters' });
    expect(root).toBeInTheDocument();
    expect(linked).toBeInTheDocument();
    expect(linked.tagName).toBe('BUTTON');
    expect(screen.getByText('contact and company')).toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Linked records' });
    expect(within(list).getByRole('button', { name: 'Harbor Coffee Roasters' })).toBeInTheDocument();
    expect(within(list).getByText('Ada Lovelace (this record)')).toBeInTheDocument();

    fireEvent.click(linked);
    await waitFor(() => expect(onOpenRecord).toHaveBeenCalledWith(company.id, 'company'));
  });

  it('opens a linked record from the list fallback', async () => {
    const contact = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace' });
    const company = await createObject(COMPANY_TYPE_ID, { name: 'Harbor Coffee Roasters' });
    await apiPost('/v1/relations', {
      relation_type_id: CONTACT_COMPANY_RELATION_TYPE_ID,
      source_id: contact.id,
      target_id: company.id,
    });

    const onOpenRecord = vi.fn();
    renderWithClient(<ConnectionsTab objectId={contact.id} onOpenRecord={onOpenRecord} />);

    const list = await screen.findByRole('list', { name: 'Linked records' });
    fireEvent.click(within(list).getByRole('button', { name: 'Harbor Coffee Roasters' }));
    expect(onOpenRecord).toHaveBeenCalledWith(company.id, 'company');
  });
});
