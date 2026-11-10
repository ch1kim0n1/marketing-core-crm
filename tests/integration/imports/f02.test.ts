import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  expectDispositionSum,
  expectLineagePerObject,
  fixtureFile,
  importToComplete,
  intentsOf,
  objectCountOfType,
  objectRelationCount,
  objectsOfType,
  relationRowsOf,
  stagingRowsOf,
  type DriveResult,
  type ImportHarness,
  type ImportSession,
  type ObjectRecordData,
} from '../harness/imports.ts';
import { companyFields, contactCompanyRelationship, field, ir } from './irs.ts';

interface F02Expected {
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly relations_created: number;
  readonly objects_by_type: { readonly company: number; readonly contact: number };
  readonly unmatched_optional_relation: number;
  readonly mapping: {
    readonly company: {
      readonly key: readonly string[];
      readonly fields: Record<string, string>;
    };
    readonly contact: {
      readonly key: readonly string[];
      readonly fields: Record<string, string>;
      readonly relationships: ReadonlyArray<Record<string, unknown>>;
    };
  };
}

let h: ImportHarness;
let s: ImportSession;
let fixture: Awaited<ReturnType<typeof loadFixture>>;
let expected: F02Expected;
let companies: DriveResult;
let contacts: DriveResult;

function contactIr(artifactId: string) {
  return ir({
    artifactId,
    table: 'f02_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [
      field('Full Name', 'name'),
      field('Email', 'email', 'trim_lower'),
      field('Stage', 'lifecycle_stage'),
    ],
    relationships: [contactCompanyRelationship()],
  });
}

beforeAll(async () => {
  fixture = await loadFixture('f02');
  expected = fixture.expected as F02Expected;
  h = await createImportHarness({ slugs: ['f02'] });
  s = h.session('f02');

  // Companies first: the contact import resolves CompanyID lookups against
  // the company objects created here.
  companies = await importToComplete(h, s, fixtureFile(fixture, 'f02_companies.csv'), (artifactId) =>
    ir({
      artifactId,
      table: 'f02_companies',
      targetType: 'company',
      key: ['external_id'],
      fields: companyFields(),
    }),
  );
  contacts = await importToComplete(h, s, fixtureFile(fixture, 'f02_contacts.csv'), contactIr);
});

afterAll(async () => {
  await h.close();
});

describe('F02 companies then contacts with relations', () => {
  it('imports both files with the expected object counts', async () => {
    expect(companies.status.state).toBe('COMPLETE');
    expect(contacts.status.state).toBe('COMPLETE');
    expect(companies.reconciliation.parsed).toBe(2);
    expect(companies.reconciliation.imported).toBe(2);
    expect(contacts.reconciliation.parsed).toBe(4);
    expect(contacts.reconciliation.imported).toBe(4);
    expectDispositionSum(companies.reconciliation);
    expectDispositionSum(contacts.reconciliation);
    expect(companies.reconciliation.quarantined).toBe(expected.quarantined_rows);
    expect(contacts.reconciliation.explicitly_skipped).toBe(expected.explicitly_skipped_rows);

    expect(await objectCountOfType(h, s.tenant.tenantId, 'company')).toBe(
      expected.objects_by_type.company,
    );
    expect(await objectCountOfType(h, s.tenant.tenantId, 'contact')).toBe(
      expected.objects_by_type.contact,
    );
    expect(expected.objects_by_type.company + expected.objects_by_type.contact).toBe(
      expected.objects_imported,
    );
  });

  it('creates exactly the expected contact_company relations', async () => {
    expect(contacts.reconciliation.relations_created).toBe(expected.relations_created);
    expect(contacts.reconciliation.unresolved_relations).toBe(0);
    expect(companies.reconciliation.relations_created).toBe(0);
    expect(await objectRelationCount(h, s.tenant.tenantId)).toBe(expected.relations_created);

    const intents = await intentsOf(h, s.tenant.tenantId, contacts.importId);
    expect(intents).toHaveLength(3);
    for (const intent of intents) {
      expect(intent.status).toBe('RESOLVED');
      expect(intent.relation_id).not.toBeNull();
      expect(intent.relation_type_key).toBe('contact_company');
      expect(intent.target_type_key).toBe('company');
      expect(intent.lookup_field).toBe('external_id');
    }
    expect(intents.map((intent) => intent.lookup_value).sort()).toEqual([
      'co-001',
      'co-001',
      'co-002',
    ]);

    const companyById = new Map(
      (await objectsOfType(h, s, 'company')).map((company) => [
        company.id,
        company.data.external_id as string,
      ]),
    );
    const contactById = new Map(
      (await objectsOfType(h, s, 'contact')).map((contact) => [
        contact.id,
        contact.data.email as string,
      ]),
    );
    const pairs = (await relationRowsOf(h, s.tenant.tenantId)).map((relation) => ({
      source: contactById.get(relation.source_id),
      target: companyById.get(relation.target_id),
      type: relation.relation_type_key,
    }));
    expect(pairs).toHaveLength(expected.relations_created);
    for (const pair of pairs) {
      expect(pair.type).toBe('contact_company');
      expect(pair.target).toMatch(/^co-00[12]$/);
      expect(pair.source).toMatch(/@acme\.example$|@beacon\.example$/);
    }
    const byEmail = new Map(
      pairs.map((pair) => [pair.source as string, pair.target as string]),
    );
    expect(byEmail.get('alice@acme.example')).toBe('co-001');
    expect(byEmail.get('bob@acme.example')).toBe('co-001');
    expect(byEmail.get('cara@beacon.example')).toBe('co-002');
    expect(byEmail.has('daniel@solo.example')).toBe(false);
  });

  it('keeps the empty CompanyID row imported without a relation intent', async () => {
    const intents = await intentsOf(h, s.tenant.tenantId, contacts.importId);
    const solo = (await objectsOfType(h, s, 'contact')).find(
      (contact) => contact.data.email === 'daniel@solo.example',
    );
    expect(solo).toBeDefined();
    // daniel@solo.example has an empty CompanyID, so no intent references his row.
    const staging = await stagingRowsOf(h, s.tenant.tenantId, contacts.importId);
    const soloRow = staging.find(
      (row) => row.payload.source?.Email === 'daniel@solo.example',
    );
    expect(soloRow).toBeDefined();
    expect(soloRow?.validation_status).toBe('IMPORTED');
    expect(intents.some((intent) => intent.staging_row_id === soloRow?.id)).toBe(false);
    expect(expected.unmatched_optional_relation).toBe(0);
  });

  it('writes one lineage row per imported object for both imports', async () => {
    await expectLineagePerObject(h, s.tenant.tenantId, companies.importId, 2);
    const contactLineage = await expectLineagePerObject(
      h,
      s.tenant.tenantId,
      contacts.importId,
      4,
    );
    const contactIds = new Set(
      (await objectsOfType(h, s, 'contact')).map((contact: ObjectRecordData) => contact.id),
    );
    for (const row of contactLineage) {
      expect(contactIds.has(row.object_id)).toBe(true);
    }

    const companyRows = await stagingRowsOf(h, s.tenant.tenantId, companies.importId);
    expect(companyRows.every((row) => row.validation_status === 'IMPORTED')).toBe(true);
    const contactRows = await stagingRowsOf(h, s.tenant.tenantId, contacts.importId);
    expect(contactRows).toHaveLength(4);
    expect(contactRows.every((row) => row.validation_status === 'IMPORTED')).toBe(true);
  });
});
