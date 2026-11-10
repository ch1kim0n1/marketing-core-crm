// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { SourceTab } from '../src/components/record/SourceTab.tsx';
import { MOCK_CURRENT_PRINCIPAL_ID } from '../src/lib/record/types.ts';
import { resetArchivedObjects } from '../src/lib/screens/archived.ts';
import { resetIntegrationMocks } from '../src/mocks/handlers-integrations.ts';
import { resetRecordMocks } from '../src/mocks/handlers-record.ts';
import { resetMockState, type MockObjectRecord } from '../src/mocks/handlers.ts';
import { server } from '../src/mocks/node.ts';
import {
  CONTACT_TYPE_ID,
  apiPatch,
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
});

function storedObjects(): MockObjectRecord[] {
  const raw = sessionStorage.getItem('bc-mock-objects-v1');
  const parsed = raw ? (JSON.parse(raw) as unknown) : null;
  return Array.isArray(parsed) ? (parsed as MockObjectRecord[]) : [];
}

function saveStoredObjects(rows: MockObjectRecord[]): void {
  sessionStorage.setItem('bc-mock-objects-v1', JSON.stringify(rows));
}

function setSourceRef(id: string, sourceRef: Record<string, unknown>): void {
  const rows = storedObjects();
  const row = rows.find((item) => item.id === id);
  if (row) row.source_ref = sourceRef;
  saveStoredObjects(rows);
}

describe('record source lineage', () => {
  it('shows the hand-made message when there is no import source', async () => {
    const record = await createObject(CONTACT_TYPE_ID, { name: 'Ada Lovelace' });
    renderWithClient(<SourceTab objectId={record.id} currentPrincipalId={null} />);

    expect(await screen.findByText('Added by hand in Business Core.')).toBeInTheDocument();
    expect(screen.getByText('This record was not created by an import.')).toBeInTheDocument();
  });

  it('shows the import card and field-level source comparisons', async () => {
    const record = await createObject(CONTACT_TYPE_ID, { name: 'Ada L.', email: 'ada@example.com' });
    await apiPatch(`/v1/objects/${record.id}`, {
      expected_version: record.version,
      patch: { name: 'Ada Lovelace' },
    });
    setSourceRef(record.id, {
      import_id: '11111111-1111-4111-8111-111111111111',
      filename: 'contacts.csv',
      artifact_sha256: 'a'.repeat(64),
      table_key: 'contacts',
      row_number: 2,
      mapping_revision: 1,
      field_sources: { name: 'Full Name', email: 'Email' },
      source_row: { 'Full Name': 'Ada L.', Email: 'ada@example.com' },
    });

    renderWithClient(<SourceTab objectId={record.id} currentPrincipalId={MOCK_CURRENT_PRINCIPAL_ID} />);

    const sourceLink = await screen.findByRole('link', { name: 'contacts.csv' });
    expect(sourceLink).toHaveAttribute('href', '/imports/11111111-1111-4111-8111-111111111111');
    const card = screen.getByRole('region', { name: 'Import source' });
    expect(within(card).getByText('contacts')).toBeInTheDocument();
    expect(within(card).getByText('2')).toBeInTheDocument();
    expect(within(card).getByText('1')).toBeInTheDocument();
    expect(within(card).getByText('a'.repeat(64))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy file checksum' })).toBeInTheDocument();

    const table = screen.getByRole('table', { name: 'Field sources' });
    expect(within(table).getByText('Full Name')).toBeInTheDocument();
    expect(within(table).getByText('Ada L.')).toBeInTheDocument();
    expect(within(table).getByText('Ada Lovelace')).toBeInTheDocument();
    expect(within(table).getAllByText('Email')).toHaveLength(2);
    expect(within(table).getAllByText('ada@example.com')).toHaveLength(2);
    expect(within(table).getAllByText('Changed since import')).toHaveLength(1);
    expect(table).toHaveTextContent('You');
  });
});
