import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  approveOf,
  createImportHarness,
  drainWorker,
  errorCodeOf,
  expectDispositionSum,
  expectLineagePerObject,
  executeOf,
  fixtureFile,
  importToComplete,
  objectsOfType,
  postMapping,
  postValidate,
  profileOf,
  reconciliationOf,
  stagingRowsOf,
  startImport,
  statusOf,
  validationOf,
  type ImportHarness,
  type ImportSession,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

interface F09CaseExpected {
  readonly http_status?: number;
  readonly error_code?: string;
  readonly same_response_as_first?: boolean;
  readonly objects_imported_total?: number;
  readonly profile_warning?: string;
  readonly links_prior_import?: boolean;
  readonly source_rows?: number;
  readonly objects_imported?: number;
  readonly quarantined_rows?: number;
  readonly explicitly_skipped_rows?: number;
  readonly objects_in_tenant?: number;
}

interface F09Expected {
  readonly source_file: string;
  readonly cases: readonly {
    readonly id: string;
    readonly scenario: string;
    readonly expected: F09CaseExpected;
  }[];
}

function expectedNumber(value: number | undefined): number {
  if (value === undefined) throw new Error('fixture manifest value missing');
  return value;
}

const EXECUTE_IDEM_KEY = 'f09-execute';

let h: ImportHarness;
let s: ImportSession;
let expected: F09Expected;
let firstImportId: string | undefined;
let firstExecuteData: unknown;

function f01Ir(artifactId: string, onDuplicate: 'review' | 'skip' | 'reject' = 'review') {
  return ir({
    artifactId,
    table: 'f01_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [
      field('Full Name', 'name'),
      field('Email', 'email', 'trim_lower'),
      field('Stage', 'lifecycle_stage'),
    ],
    onDuplicate,
  });
}

beforeAll(async () => {
  expected = (await loadFixture('f09')).expected as F09Expected;
  h = await createImportHarness({ slugs: ['f09'] });
  s = h.session('f09');
});

afterAll(async () => {
  await h.close();
});

describe('F09 idempotency and duplicate artifacts', () => {
  it('F09a replays the stored execute response after completion', async () => {
    const caseA = expected.cases.find((entry) => entry.id === 'F09a');
    expect(caseA?.expected.same_response_as_first).toBe(true);
    expect(caseA?.expected.objects_imported_total).toBe(2);

    const base = await loadFixture('f01');
    const file = fixtureFile(base, expected.source_file);
    const created = await startImport(h, s, file);
    const mapping = await postMapping(h, s, created.importId, f01Ir(created.artifactId));
    await postValidate(h, s, created.importId);
    await drainWorker(h.worker);
    const validation = await validationOf(h, s, created.importId);
    const approval = await approveOf(h, s, created.importId, {
      mappingHash: mapping.mapping_hash,
      validationHash: validation.validation_hash,
    });

    const first = await executeOf(h, s, created.importId, approval.approval_token, EXECUTE_IDEM_KEY);
    expect(first.statusCode).toBe(200);
    firstExecuteData = (first.json() as { data: unknown }).data;
    firstImportId = created.importId;
    await drainWorker(h.worker);
    expect((await statusOf(h, s, created.importId)).state).toBe('COMPLETE');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(2);

    const replay = await executeOf(h, s, created.importId, approval.approval_token, EXECUTE_IDEM_KEY);
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { data: unknown }).data).toEqual(firstExecuteData);
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(2);
    const counts = await reconciliationOf(h, s, created.importId);
    expectDispositionSum(counts);
    expect(counts.imported).toBe(2);
    await expectLineagePerObject(h, s.tenant.tenantId, created.importId, 2);
  });

  it('F09b rejects the same key with a different payload', async () => {
    const caseB = expected.cases.find((entry) => entry.id === 'F09b');
    expect(caseB?.expected.http_status).toBe(409);
    expect(caseB?.expected.error_code).toBe('IDEMPOTENCY_CONFLICT');
    expect(firstImportId).toBeDefined();
    if (firstImportId === undefined) return;

    const conflict = await h.call(s, 'POST', `/v1/imports/${firstImportId}/execute`, {
      body: { approval_token: 'a-different-payload-token' },
      idemKey: EXECUTE_IDEM_KEY,
    });
    expect(conflict.statusCode).toBe(409);
    expect(errorCodeOf(conflict)).toBe('IDEMPOTENCY_CONFLICT');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(2);
  });

  it('F09c links the prior import and explicitly skips every duplicate row', async () => {
    const caseC = expected.cases.find((entry) => entry.id === 'F09c');
    expect(caseC?.expected.profile_warning).toBe('DUPLICATE_ARTIFACT');
    expect(caseC?.expected.links_prior_import).toBe(true);
    expect(firstImportId).toBeDefined();
    if (firstImportId === undefined) return;

    const base = await loadFixture('f01');
    const file = fixtureFile(base, expected.source_file);
    const result = await importToComplete(h, s, file, (artifactId) =>
      f01Ir(artifactId, 'skip'),
    );

    const profile = await profileOf(h, s, result.importId);
    expect(profile.warnings).toContain('DUPLICATE_ARTIFACT');

    const status = await statusOf(h, s, result.importId);
    expect(status.prior_import_id).toBe(firstImportId);

    expect(result.status.state).toBe('COMPLETE');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(expectedNumber(caseC?.expected.source_rows));
    expect(result.reconciliation.imported).toBe(expectedNumber(caseC?.expected.objects_imported));
    expect(result.reconciliation.quarantined).toBe(expectedNumber(caseC?.expected.quarantined_rows));
    expect(result.reconciliation.explicitly_skipped).toBe(
      expectedNumber(caseC?.expected.explicitly_skipped_rows),
    );
    expect(result.validation.skipped).toBe(expectedNumber(caseC?.expected.explicitly_skipped_rows));

    // No new objects: the tenant still holds only the two F09a contacts.
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(
      expectedNumber(caseC?.expected.objects_in_tenant),
    );
    const staging = await stagingRowsOf(h, s.tenant.tenantId, result.importId);
    expect(staging).toHaveLength(expectedNumber(caseC?.expected.source_rows));
    expect(staging.every((row) => row.validation_status === 'SKIPPED')).toBe(true);
    await expectLineagePerObject(h, s.tenant.tenantId, result.importId, 0);
  });
});
