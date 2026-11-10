import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  expectDispositionSum,
  expectLineagePerObject,
  fixtureFile,
  importToComplete,
  objectsOfType,
  stagingRowsOf,
  statusOf,
  validationOf,
  type ImportHarness,
  type ImportSession,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

interface F01Expected {
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly relations_created: number;
  readonly expected_contacts: ReadonlyArray<{ name: string; email: string }>;
}

let h: ImportHarness;
let s: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['f01'] });
  s = h.session('f01');
});

afterAll(async () => {
  await h.close();
});

describe('F01 clean CSV import', () => {
  it('imports every row, normalizes emails and satisfies reconciliation', async () => {
    const fixture = await loadFixture('f01');
    const expected = fixture.expected as F01Expected;
    const file = fixtureFile(fixture, 'f01_contacts.csv');

    const result = await importToComplete(h, s, file, (artifactId) =>
      ir({
        artifactId,
        table: 'f01_contacts',
        targetType: 'contact',
        key: ['email'],
        fields: [
          field('Full Name', 'name'),
          field('Email', 'email', 'trim_lower'),
          field('Stage', 'lifecycle_stage'),
        ],
      }),
    );

    expect(result.status.state).toBe('COMPLETE');
    expect(result.validation.status).toBe('VALID');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(expected.source_rows);
    expect(result.reconciliation.imported).toBe(expected.objects_imported);
    expect(result.reconciliation.quarantined).toBe(expected.quarantined_rows);
    expect(result.reconciliation.explicitly_skipped).toBe(expected.explicitly_skipped_rows);
    expect(result.reconciliation.relations_created).toBe(expected.relations_created);
    expect(result.reconciliation.unresolved_relations).toBe(0);
    expect(result.reconciliation.complete).toBe(true);
    expectDispositionSum({
      parsed: result.validation.parsed,
      imported: result.validation.valid,
      quarantined: result.validation.quarantined,
      skipped: result.validation.skipped,
    });

    const contacts = await objectsOfType(h, s, 'contact');
    expect(contacts).toHaveLength(expected.objects_imported);
    for (const wanted of expected.expected_contacts) {
      const found = contacts.find((contact) => contact.data.email === wanted.email);
      expect(found, `contact ${wanted.email} exists`).toBeDefined();
      expect(found?.data.name).toBe(wanted.name);
      expect(found?.source_ref?.import_id).toBe(result.importId);
    }

    const staging = await stagingRowsOf(h, s.tenant.tenantId, result.importId);
    expect(staging).toHaveLength(expected.source_rows);
    for (const row of staging) {
      expect(row.validation_status).toBe('IMPORTED');
    }

    const lineage = await expectLineagePerObject(
      h,
      s.tenant.tenantId,
      result.importId,
      expected.objects_imported,
    );
    const objectIds = new Set(contacts.map((contact) => contact.id));
    for (const row of lineage) {
      expect(objectIds.has(row.object_id)).toBe(true);
    }

    const status = await statusOf(h, s, result.importId);
    expect(status.state).toBe('COMPLETE');
    expect(status.counts.imported).toBe(expected.objects_imported);
    const validation = await validationOf(h, s, result.importId);
    expect(validation.parsed).toBe(expected.source_rows);
  });
});
