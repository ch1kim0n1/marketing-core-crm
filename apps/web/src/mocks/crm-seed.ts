import type { MockObjectRecord, MockRelation } from './handlers.ts';

// Deterministic CRM seed data and the 10k-contact bulk tenant. Everything here
// is synthetic. Seeds are merged into reads per workspace; they are never
// written to sessionStorage so resetMockState keeps working.

export const BULK_WORKSPACE_ID = '00000000-0000-4000-8000-00000000b010';
export const BULK_CONTACT_COUNT = 10_000;

function seedId(prefix: string, index: number): string {
  return `seed-${prefix}-${String(index).padStart(2, '0')}`;
}

function seedRecord(
  id: string,
  typeKey: string,
  typeId: string,
  data: Record<string, unknown>,
  createdAt: string,
): MockObjectRecord {
  return {
    id,
    type_id: typeId,
    type_key: typeKey,
    data,
    version: 1,
    source_ref: null,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

export const CRM_SEED_OBJECTS: MockObjectRecord[] = [
  seedRecord(
    'seed-company-harbor',
    'company',
    '22222222-2222-4222-8222-222222222222',
    { name: 'Harbor Coffee Roasters', domain: 'harborcoffee.example.com', industry: 'Food and drink' },
    '2025-09-01T00:00:00.000Z',
  ),
  seedRecord(
    'seed-pipeline-sales',
    'pipeline',
    '66666666-6666-4666-8666-666666666666',
    {
      name: 'Sales',
      stages: [
        { key: 'new', name: 'New', position: 0 },
        { key: 'qualified', name: 'Qualified', position: 1 },
        { key: 'proposal', name: 'Proposal', position: 2 },
        { key: 'won', name: 'Won', position: 3 },
        { key: 'lost', name: 'Lost', position: 4 },
      ],
    },
    '2025-09-01T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 1),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Website redesign', amount_minor: 125000, currency: 'USD', stage: 'new', expected_close: '2026-11-20' },
    '2025-09-02T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 2),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Retainer Q1', amount_minor: 300000, currency: 'USD', stage: 'qualified', expected_close: '2026-12-15' },
    '2025-09-03T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 3),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'SEO audit', amount_minor: 75000, currency: 'USD', stage: 'qualified', expected_close: '2026-11-30' },
    '2025-09-04T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 4),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Brand package', amount_minor: 200000, currency: 'USD', stage: 'proposal', expected_close: '2026-12-05' },
    '2025-09-05T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 5),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Landing pages', amount_minor: 95000, currency: 'USD', stage: 'proposal', expected_close: '2026-12-01' },
    '2025-09-06T00:00:00.000Z',
  ),
  // Open deal with no amount_minor: exercises source_coverage below 1.
  seedRecord(
    seedId('deal', 6),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Social plan', currency: 'USD', stage: 'new', expected_close: '2026-12-10' },
    '2025-09-07T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 7),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Email migration', amount_minor: 180000, currency: 'USD', stage: 'won', expected_close: '2026-10-15' },
    '2025-09-08T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 8),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Print campaign', amount_minor: 30000, currency: 'USD', stage: 'lost', expected_close: '2026-09-30' },
    '2025-09-09T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 9),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Analytics setup', amount_minor: 140000, currency: 'USD', stage: 'new', expected_close: '2026-12-20' },
    '2025-09-09T12:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 10),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Content calendar', amount_minor: 60000, currency: 'USD', stage: 'qualified', expected_close: '2027-01-15' },
    '2025-09-10T00:00:00.000Z',
  ),
  seedRecord(
    seedId('deal', 11),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Support retainer', amount_minor: 240000, currency: 'USD', stage: 'won', expected_close: '2026-10-30' },
    '2025-09-11T00:00:00.000Z',
  ),
  // EUR amount exercises the mixed-currency column total rule on the board.
  seedRecord(
    seedId('deal', 12),
    'deal',
    '33333333-3333-4333-8333-333333333333',
    { title: 'Trade show booth', amount_minor: 88000, currency: 'EUR', stage: 'lost', expected_close: '2026-08-31' },
    '2025-09-12T00:00:00.000Z',
  ),
  seedRecord(
    seedId('lead', 1),
    'lead',
    '55555555-5555-4555-8555-555555555555',
    { status: 'new', source: 'website', score: 40 },
    '2025-09-10T00:00:00.000Z',
  ),
  seedRecord(
    seedId('lead', 2),
    'lead',
    '55555555-5555-4555-8555-555555555555',
    { status: 'contacted', source: 'referral', score: 65 },
    '2025-09-11T00:00:00.000Z',
  ),
  seedRecord(
    seedId('lead', 3),
    'lead',
    '55555555-5555-4555-8555-555555555555',
    { status: 'new', source: 'webinar' },
    '2025-09-12T00:00:00.000Z',
  ),
  seedRecord(
    seedId('lead', 4),
    'lead',
    '55555555-5555-4555-8555-555555555555',
    { status: 'won', source: 'website' },
    '2025-09-13T00:00:00.000Z',
  ),
  seedRecord(
    'seed-segment-qualified',
    'segment',
    '77777777-7777-4777-8777-777777777777',
    {
      name: 'Qualified contacts',
      target_type: 'contact',
      filter_ast: { op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'qualified' }] },
    },
    '2025-09-14T00:00:00.000Z',
  ),
  seedRecord(
    seedId('campaign', 1),
    'campaign',
    '99999999-9999-4999-8999-999999999999',
    {
      name: 'Spring email series',
      channel: 'email',
      status: 'active',
      budget_minor: 500000,
      currency: 'USD',
      starts_on: '2026-03-01',
      ends_on: '2026-05-31',
    },
    '2025-09-15T00:00:00.000Z',
  ),
  seedRecord(
    seedId('campaign', 2),
    'campaign',
    '99999999-9999-4999-8999-999999999999',
    { name: 'Winter webinar', channel: 'events', status: 'draft', currency: 'USD' },
    '2025-09-16T00:00:00.000Z',
  ),
];

export const CRM_SEED_RELATIONS: MockRelation[] = [
  {
    id: 'seed-relation-campaign-segment',
    relation_type_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    source_id: 'seed-campaign-01',
    target_id: 'seed-segment-qualified',
    created_at: '2025-09-15T00:00:00.000Z',
  },
];

// ------------------------------------------------------------------- bulk set

const BULK_STAGES = ['new', 'qualified', 'customer', 'subscriber'];

let bulkContacts: MockObjectRecord[] | null = null;

export function bulkContactRecords(): MockObjectRecord[] {
  if (bulkContacts) return bulkContacts;
  const base = Date.parse('2025-01-01T00:00:00.000Z');
  bulkContacts = Array.from({ length: BULK_CONTACT_COUNT }, (_, index) => {
    const padded = String(index + 1).padStart(5, '0');
    return {
      id: `bulk-${padded}`,
      type_id: '11111111-1111-4111-8111-111111111111',
      type_key: 'contact',
      data: {
        external_id: `bulk-${padded}`,
        name: `Bulk Person ${padded}`,
        email: `person${padded}@bulk.example`,
        phone: index % 3 === 0 ? `+1 555 01${String(index % 100).padStart(2, '0')}` : null,
        lifecycle_stage: BULK_STAGES[index % BULK_STAGES.length],
        source: 'bulk-fixture',
      },
      version: 1,
      source_ref: { fixture: 'bulk-contacts-10k', row_number: index + 1 },
      created_at: new Date(base + index * 3_600_000).toISOString(),
      updated_at: new Date(base + index * 3_600_000).toISOString(),
    };
  });
  return bulkContacts;
}

export function bulkContactById(id: string): MockObjectRecord | null {
  const match = /^bulk-(\d{5})$/.exec(id);
  if (!match) return null;
  const index = Number(match[1]) - 1;
  if (index < 0 || index >= BULK_CONTACT_COUNT) return null;
  return bulkContactRecords()[index] ?? null;
}

// Seeds and bulk records carry no workspace field; handlers stamp stored
// records with the request workspace and treat missing values as the default
// mock workspace for backwards compatibility with persisted state.
export function recordWorkspace(record: { workspace?: string }): string {
  return record.workspace ?? 'mock-workspace';
}
