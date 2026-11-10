import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  expectDispositionSum,
  expectLineagePerObject,
  fixtureFile,
  importToComplete,
  objectsOfType,
  rejectedRowsOf,
  stagingRowsOf,
  type ImportHarness,
  type ImportSession,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

interface F03Expected {
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly duplicate_policy: string;
}

let h: ImportHarness;
let s: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['f03'] });
  s = h.session('f03');
});

afterAll(async () => {
  await h.close();
});

describe('F03 in-file duplicate with reject policy', () => {
  it('imports the first row and rejects the normalized-email collision', async () => {
    const fixture = await loadFixture('f03');
    const expected = fixture.expected as F03Expected;
    expect(expected.duplicate_policy).toBe('reject');

    const result = await importToComplete(h, s, fixtureFile(fixture, 'f03_duplicates.csv'), (artifactId) =>
      ir({
        artifactId,
        table: 'f03_duplicates',
        targetType: 'contact',
        key: ['email'],
        fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
        onDuplicate: 'reject',
      }),
    );

    expect(result.status.state).toBe('COMPLETE');
    expect(result.validation.status).toBe('WARNINGS');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(expected.source_rows);
    expect(result.reconciliation.imported).toBe(expected.objects_imported);
    expect(result.reconciliation.quarantined).toBe(expected.quarantined_rows);
    expect(result.reconciliation.explicitly_skipped).toBe(expected.explicitly_skipped_rows);
    expect(result.reconciliation.complete).toBe(true);

    const rejected = await rejectedRowsOf(h, s, result.importId);
    expect(rejected).toHaveLength(expected.quarantined_rows);
    expect(rejected[0]?.row_number).toBe(2);
    expect(rejected[0]?.error_code).toBe('DUPLICATE_KEY');

    const staging = await stagingRowsOf(h, s.tenant.tenantId, result.importId);
    expect(staging).toHaveLength(expected.source_rows);
    expect(staging[0]?.validation_status).toBe('IMPORTED');
    expect(staging[1]?.validation_status).toBe('REJECTED');
    expect(
      staging[1]?.errors.some((error) => error.error_code === 'DUPLICATE_KEY'),
    ).toBe(true);

    // The first row wins; the conflicting second row is not merged or imported.
    const contacts = await objectsOfType(h, s, 'contact');
    expect(contacts).toHaveLength(expected.objects_imported);
    expect(contacts[0]?.data.name).toBe('Alice Chen');
    expect(contacts[0]?.data.email).toBe('alice@acme.example');

    await expectLineagePerObject(h, s.tenant.tenantId, result.importId, expected.objects_imported);
  });
});
