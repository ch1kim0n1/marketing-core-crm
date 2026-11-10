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
  type ObjectRecordData,
} from '../harness/imports.ts';
import { dealFields, ir } from './irs.ts';

interface F12Expected {
  readonly target_type: string;
  readonly mapping: {
    readonly key: readonly string[];
    readonly fields: Record<string, string>;
  };
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly imported: ReadonlyArray<Record<string, unknown>>;
  readonly quarantined: ReadonlyArray<{ external_id: string; error_code: string }>;
}

let h: ImportHarness;
let s: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['f12'] });
  s = h.session('f12');
});

afterAll(async () => {
  await h.close();
});

describe('F12 deal import with typed transforms', () => {
  it('imports valid deals and quarantines every invalid row with its error code', async () => {
    const fixture = await loadFixture('f12');
    const expected = fixture.expected as F12Expected;
    expect(expected.target_type).toBe('deal');

    const result = await importToComplete(h, s, fixtureFile(fixture, 'f12_deals.csv'), (artifactId) =>
      ir({
        artifactId,
        table: 'f12_deals',
        targetType: 'deal',
        key: ['external_id'],
        fields: dealFields(),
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
    expectDispositionSum({
      parsed: result.validation.parsed,
      imported: result.validation.valid,
      quarantined: result.validation.quarantined,
      skipped: result.validation.skipped,
    });
    expect(result.validation.parsed).toBe(expected.source_rows);
    expect(result.validation.valid).toBe(expected.objects_imported);
    expect(result.validation.quarantined).toBe(expected.quarantined_rows);

    const deals = await objectsOfType(h, s, 'deal');
    expect(deals).toHaveLength(expected.objects_imported);
    for (const wanted of expected.imported) {
      const found = deals.find(
        (deal: ObjectRecordData) => deal.data.external_id === wanted.external_id,
      );
      expect(found, `deal ${String(wanted.external_id)} exists`).toBeDefined();
      expect(found?.data.amount_minor).toBe(wanted.amount_minor);
      expect(found?.data.currency).toBe(wanted.currency);
      expect(found?.data.expected_close).toBe(wanted.expected_close);
      expect(found?.data.title).toBeDefined();
    }
    // Minor units are integers, never floats.
    for (const deal of deals) {
      expect(Number.isInteger(deal.data.amount_minor)).toBe(true);
    }

    const rejected = await rejectedRowsOf(h, s, result.importId);
    expect(rejected).toHaveLength(expected.quarantined_rows);
    const byExternalId = new Map<string, string>();
    const staging = await stagingRowsOf(h, s.tenant.tenantId, result.importId);
    for (const row of staging) {
      const dealId = row.payload.source?.deal_id;
      if (typeof dealId !== 'string') continue;
      if (row.validation_status === 'QUARANTINED' || row.validation_status === 'REJECTED') {
        const code = row.errors[0]?.error_code;
        expect(code).toBeDefined();
        byExternalId.set(dealId, code as string);
      }
    }
    expect(byExternalId.size).toBe(expected.quarantined_rows);
    for (const wanted of expected.quarantined) {
      expect(byExternalId.get(wanted.external_id)).toBe(wanted.error_code);
    }
    const rejectedCodes = rejected.map((row) => row.error_code).sort();
    expect(rejectedCodes).toEqual(
      expected.quarantined.map((row) => row.error_code).sort(),
    );

    const importedRows = staging.filter((row) => row.validation_status === 'IMPORTED');
    expect(importedRows.map((row) => row.payload.source?.deal_id).sort()).toEqual(
      expected.imported.map((row) => row.external_id).sort(),
    );

    await expectLineagePerObject(h, s.tenant.tenantId, result.importId, expected.objects_imported);
  });
});
