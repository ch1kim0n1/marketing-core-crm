import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  drainWorker,
  errorCodeOf,
  expectDispositionSum,
  expectLineagePerObject,
  finishImport,
  fixtureFile,
  importJobRow,
  lineageOf,
  objectCountOfType,
  objectsOfType,
  profileOf,
  stagingRowsOf,
  startImport,
  statusOf,
  type ImportHarness,
  type ImportSession,
  type ObjectRecordData,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

interface F11JsonExpected {
  readonly file: string;
  readonly profiled_columns: readonly string[];
  readonly column_types: Record<string, string>;
  readonly unmappable_columns: ReadonlyArray<{ column: string; reason: string }>;
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly field_coverage_reports_unmapped: readonly string[];
  readonly expected_contacts: ReadonlyArray<{ name: string; email: string }>;
}

interface F11MalformedExpected {
  readonly file: string;
  readonly expected: {
    readonly job_state: string;
    readonly error_code: string;
    readonly staging_rows: number;
    readonly objects_imported: number;
  };
}

type F11Case = F11JsonExpected | F11MalformedExpected;

interface F11Expected {
  readonly cases: readonly F11Case[];
}

let h: ImportHarness;
let s: ImportSession;
let expected: F11Expected;
let dataFixture: Awaited<ReturnType<typeof loadFixture>>;
let importedContactCount = 0;

function isJsonCase(entry: F11Case): entry is F11JsonExpected {
  return 'profiled_columns' in entry;
}

function jsonIr(artifactId: string) {
  return ir({
    artifactId,
    table: 'f11_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [
      field('id', 'external_id'),
      field('name', 'name'),
      field('email', 'email', 'trim_lower'),
    ],
  });
}

beforeAll(async () => {
  expected = (await loadFixture('f11')).expected as F11Expected;
  dataFixture = await loadFixture('f11');
  h = await createImportHarness({ slugs: ['f11'] });
  s = h.session('f11');
});

afterAll(async () => {
  await h.close();
});

describe('F11 nested JSON import', () => {
  it('flattens nested objects, reports arrays and imports scalar rows', async () => {
    const jsonCase = expected.cases.find(isJsonCase);
    expect(jsonCase).toBeDefined();
    if (jsonCase === undefined) return;

    const file = fixtureFile(dataFixture, jsonCase.file);
    const created = await startImport(h, s, file);

    const profile = await profileOf(h, s, created.importId);
    expect(profile.tables).toHaveLength(1);
    expect(profile.tables[0]?.key).toBe('f11_contacts');
    expect(profile.tables[0]?.columns.map((column) => column.name)).toEqual(
      jsonCase.profiled_columns,
    );
    for (const [column, type] of Object.entries(jsonCase.column_types)) {
      const found = profile.tables[0]?.columns.find((entry) => entry.name === column);
      expect(found?.inferred_type).toBe(type);
    }
    for (const unmappable of jsonCase.unmappable_columns) {
      expect(profile.warnings).toContain(unmappable.reason);
    }

    const result = await finishImport(h, s, created, jsonIr(created.artifactId));

    expect(result.status.state).toBe('COMPLETE');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(jsonCase.source_rows);
    expect(result.reconciliation.imported).toBe(jsonCase.objects_imported);
    expect(result.reconciliation.quarantined).toBe(jsonCase.quarantined_rows);
    expect(result.reconciliation.explicitly_skipped).toBe(jsonCase.explicitly_skipped_rows);

    // Field coverage reports the array column as unmapped; it is never
    // silently stringified into an object field.
    for (const column of jsonCase.field_coverage_reports_unmapped) {
      expect(result.validation.unmapped_columns).toContain(column);
    }

    const contacts = await objectsOfType(h, s, 'contact');
    expect(contacts).toHaveLength(jsonCase.objects_imported);
    importedContactCount = contacts.length;
    for (const wanted of jsonCase.expected_contacts) {
      const found = contacts.find(
        (contact: ObjectRecordData) => contact.data.email === wanted.email,
      );
      expect(found, `contact ${wanted.email} exists`).toBeDefined();
      expect(found?.data.name).toBe(wanted.name);
      expect(String(found?.data.external_id)).toMatch(/^ct-40[123]$/);
    }
    for (const contact of contacts) {
      expect(contact.data.tags).toBeUndefined();
      expect(contact.data.company).toBeUndefined();
    }

    await expectLineagePerObject(h, s.tenant.tenantId, result.importId, jsonCase.objects_imported);
  });

  it('fails the malformed JSON artifact with INVALID_JSON and no staging rows', async () => {
    const malformedCase = expected.cases.find(
      (entry): entry is F11MalformedExpected => !isJsonCase(entry),
    );
    expect(malformedCase).toBeDefined();
    if (malformedCase === undefined) return;

    const file = fixtureFile(dataFixture, malformedCase.file);
    const created = await startImport(h, s, file);
    await drainWorker(h.worker);

    const status = await statusOf(h, s, created.importId);
    expect(status.state).toBe(malformedCase.expected.job_state);
    const job = await importJobRow(h, s.tenant.tenantId, created.importId);
    const error = job.metadata.error as { code?: string } | undefined;
    expect(error?.code).toBe(malformedCase.expected.error_code);

    expect(await stagingRowsOf(h, s.tenant.tenantId, created.importId)).toHaveLength(
      malformedCase.expected.staging_rows,
    );
    expect(await lineageOf(h, s.tenant.tenantId, created.importId)).toHaveLength(0);
    expect(await objectCountOfType(h, s.tenant.tenantId, 'contact')).toBe(importedContactCount);

    const validationRes = await h.call(s, 'GET', `/v1/imports/${created.importId}/validation`);
    expect(validationRes.statusCode).toBe(404);
    expect(errorCodeOf(validationRes)).toBe('NOT_FOUND');
  });
});
