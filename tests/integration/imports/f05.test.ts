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
  intentsOf,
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

interface F05Contact {
  readonly name: string;
  readonly email: string;
}

interface F05Case {
  readonly file: string;
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly expected_contacts: readonly F05Contact[];
  readonly first_header?: string;
}

interface F05Expected {
  readonly cases: readonly (F05Case & {
    readonly detected_encoding?: string;
    readonly bom_stripped?: boolean;
    readonly review_required?: boolean;
    readonly warning_code?: string;
    readonly before_acknowledgement?: { approve_allowed: boolean };
    readonly after_acknowledgement?: {
      source_rows: number;
      objects_imported: number;
      quarantined_rows: number;
      explicitly_skipped_rows: number;
      expected_contacts: readonly F05Contact[];
    };
  })[];
}

let h: ImportHarness;
let s: ImportSession;
let expected: F05Expected;

function latin1Ir(artifactId: string) {
  return ir({
    artifactId,
    table: 'f05_latin1_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
  });
}

beforeAll(async () => {
  expected = (await loadFixture('f05')).expected as F05Expected;
  h = await createImportHarness({ slugs: ['f05'] });
  s = h.session('f05');
});

afterAll(async () => {
  await h.close();
});

describe('F05 UTF-8 BOM is stripped automatically', () => {
  it('imports the BOM file without an encoding acknowledgement', async () => {
    const fixture = await loadFixture('f05');
    const bomCase = expected.cases.find((entry) => entry.file === 'f05_utf8_bom_contacts.csv');
    expect(bomCase).toBeDefined();
    if (bomCase === undefined) return;

    const result = await importToComplete(
      h,
      s,
      fixtureFile(fixture, 'f05_utf8_bom_contacts.csv'),
      (artifactId) =>
        ir({
          artifactId,
          table: 'f05_utf8_bom_contacts',
          targetType: 'contact',
          key: ['email'],
          fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
        }),
    );

    expect(result.status.state).toBe('COMPLETE');
    expect(result.profile.warnings).not.toContain('ENCODING_NOT_UTF8');
    expect(result.profile.tables[0]?.columns[0]?.name).toBe(bomCase.first_header);
    expect(result.validation.status).toBe('VALID');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(bomCase.source_rows);
    expect(result.reconciliation.imported).toBe(bomCase.objects_imported);
    expect(result.reconciliation.quarantined).toBe(bomCase.quarantined_rows);
    expect(result.reconciliation.explicitly_skipped).toBe(bomCase.explicitly_skipped_rows);

    const contacts = await objectsOfType(h, s, 'contact');
    for (const wanted of bomCase.expected_contacts) {
      const found = contacts.find((contact) => contact.data.email === wanted.email);
      expect(found?.data.name).toBe(wanted.name);
    }
    await expectLineagePerObject(
      h,
      s.tenant.tenantId,
      result.importId,
      bomCase.objects_imported,
    );
  });
});

describe('F05 windows-1252 file requires acknowledgement', () => {
  it('fails validation until ENCODING_NOT_UTF8 is acknowledged, then imports', async () => {
    const fixture = await loadFixture('f05');
    const latinCase = expected.cases.find((entry) => entry.file === 'f05_latin1_contacts.csv');
    const after = latinCase?.after_acknowledgement;
    expect(latinCase?.warning_code).toBe('ENCODING_NOT_UTF8');
    expect(latinCase?.before_acknowledgement?.approve_allowed).toBe(false);
    expect(after).toBeDefined();
    if (latinCase === undefined || after === undefined) return;

    const file = fixtureFile(fixture, 'f05_latin1_contacts.csv');
    const created = await startImport(h, s, file);

    const profile = await profileOf(h, s, created.importId);
    expect(profile.warnings).toContain('ENCODING_NOT_UTF8');
    expect(profile.tables[0]?.columns[0]?.name).toBe('contact_id');

    const mapping = await postMapping(h, s, created.importId, latin1Ir(created.artifactId));
    await postValidate(h, s, created.importId);
    await drainWorker(h.worker);

    const failed = await validationOf(h, s, created.importId);
    expect(failed.status).toBe('FAILED');
    expect(failed.errors.some((error) => error.error_code === 'ENCODING_NOT_UTF8')).toBe(true);
    expect((await statusOf(h, s, created.importId)).state).toBe('VALIDATED');

    // Approval is not allowed while the encoding warning is unacknowledged.
    const approveAttempt = await h.call(s, 'POST', `/v1/imports/${created.importId}/approve`, {
      body: { mapping_hash: mapping.mapping_hash, validation_hash: failed.validation_hash },
      idemKey: 'f05-approve-before-ack',
    });
    expect(approveAttempt.statusCode).toBe(409);
    expect(errorCodeOf(approveAttempt)).toBe('INVALID_IMPORT_STATE');

    await postValidate(h, s, created.importId, {
      acknowledgeWarnings: ['ENCODING_NOT_UTF8'],
    });
    await drainWorker(h.worker);

    const validation = await validationOf(h, s, created.importId);
    expect(validation.status).toBe('WARNINGS');
    expect(validation.warnings).toContain('ENCODING_NOT_UTF8');
    expectDispositionSum({
      parsed: validation.parsed,
      imported: validation.valid,
      quarantined: validation.quarantined,
      skipped: validation.skipped,
    });
    expect(validation.parsed).toBe(after.source_rows);
    expect(validation.valid).toBe(after.objects_imported);

    const approval = await approveOf(h, s, created.importId, {
      mappingHash: mapping.mapping_hash,
      validationHash: validation.validation_hash,
    });
    const execution = await executeOf(h, s, created.importId, approval.approval_token);
    expect(execution.statusCode).toBe(200);
    await drainWorker(h.worker);

    const status = await statusOf(h, s, created.importId);
    expect(status.state).toBe('COMPLETE');
    const counts = await reconciliationOf(h, s, created.importId);
    expectDispositionSum({
      parsed: counts.parsed,
      imported: counts.imported,
      quarantined: counts.quarantined,
      explicitly_skipped: counts.explicitly_skipped,
    });
    expect(counts.complete).toBe(true);
    expect(counts.parsed).toBe(after.source_rows);
    expect(counts.imported).toBe(after.objects_imported);
    expect(counts.quarantined).toBe(after.quarantined_rows);
    expect(counts.explicitly_skipped).toBe(after.explicitly_skipped_rows);

    const contacts = await objectsOfType(h, s, 'contact');
    for (const wanted of after.expected_contacts) {
      const found = contacts.find((contact) => contact.data.email === wanted.email);
      expect(found?.data.name).toBe(wanted.name);
    }
    const latinContacts = contacts.filter((contact) =>
      after.expected_contacts.some((wanted) => wanted.email === contact.data.email),
    );
    expect(latinContacts).toHaveLength(after.objects_imported);
    await expectLineagePerObject(
      h,
      s.tenant.tenantId,
      created.importId,
      after.objects_imported,
    );
    const staging = await stagingRowsOf(h, s.tenant.tenantId, created.importId);
    expect(staging.every((row) => row.validation_status === 'IMPORTED')).toBe(true);
    expect(await intentsOf(h, s.tenant.tenantId, created.importId)).toHaveLength(0);
  });
});
