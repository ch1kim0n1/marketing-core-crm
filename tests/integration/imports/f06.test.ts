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
  type ImportHarness,
  type ImportSession,
  type ObjectRecordData,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

interface F06ExpectedContact {
  readonly name: string;
  readonly email: string;
  readonly notes: string;
}

interface F06Expected {
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly formula_like_warnings: { readonly code: string; readonly count: number };
  readonly unmapped_source_columns: readonly string[];
  readonly expected_contacts: readonly F06ExpectedContact[];
}

let h: ImportHarness;
let s: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['f06'] });
  s = h.session('f06');
});

afterAll(async () => {
  await h.close();
});

describe('F06 formula-like values stay literal text', () => {
  it('stores hostile values verbatim and reports warnings plus unmapped columns', async () => {
    const fixture = await loadFixture('f06');
    const expected = fixture.expected as F06Expected;

    const result = await importToComplete(h, s, fixtureFile(fixture, 'f06_formula_contacts.csv'), (artifactId) =>
      ir({
        artifactId,
        table: 'f06_formula_contacts',
        targetType: 'contact',
        key: ['email'],
        fields: [
          field('Full Name', 'name'),
          field('Email', 'email', 'trim_lower'),
          field('Notes', 'notes'),
        ],
      }),
    );

    expect(result.status.state).toBe('COMPLETE');
    expect(result.validation.status).toBe('WARNINGS');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(expected.source_rows);
    expect(result.reconciliation.imported).toBe(expected.objects_imported);
    expect(result.reconciliation.quarantined).toBe(expected.quarantined_rows);
    expect(result.reconciliation.explicitly_skipped).toBe(expected.explicitly_skipped_rows);

    expect(result.validation.warning_counts?.[expected.formula_like_warnings.code]).toBe(
      expected.formula_like_warnings.count,
    );
    expect(result.validation.warnings).toContain(expected.formula_like_warnings.code);
    for (const column of expected.unmapped_source_columns) {
      expect(result.validation.unmapped_columns).toContain(column);
    }

    const contacts = await objectsOfType(h, s, 'contact');
    expect(contacts).toHaveLength(expected.objects_imported);
    for (const wanted of expected.expected_contacts) {
      const found = contacts.find(
        (contact: ObjectRecordData) => contact.data.email === wanted.email,
      );
      expect(found, `contact ${wanted.email} exists`).toBeDefined();
      // Values are stored verbatim: never evaluated, never fetched, never stripped.
      expect(found?.data.name).toBe(wanted.name);
      expect(found?.data.notes).toBe(wanted.notes);
    }

    const staging = await stagingRowsOf(h, s.tenant.tenantId, result.importId);
    expect(staging).toHaveLength(expected.source_rows);
    expect(staging.every((row) => row.validation_status === 'IMPORTED')).toBe(true);
    await expectLineagePerObject(h, s.tenant.tenantId, result.importId, expected.objects_imported);
  });
});
