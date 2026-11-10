// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { server } from '../src/mocks/node.ts';
import { MAX_UPLOAD_BYTES, OBJECT_TYPE_IDS, RELATION_TYPE_IDS, resetMockState } from '../src/mocks/handlers.ts';
import { fixtureByFilename } from '../src/mocks/fixtures.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };

function idem(): { 'Idempotency-Key': string } {
  return { 'Idempotency-Key': crypto.randomUUID() };
}

function headers(extra: Record<string, string> = {}) {
  return { 'content-type': 'application/json', ...WORKSPACE, ...extra };
}

async function createImport(filename: string, sizeBytes: number): Promise<string> {
  const response = await fetch(`${BASE}/v1/imports`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify({ filename, size_bytes: sizeBytes, sha256: 'a'.repeat(64) }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: { import_id: string } };
  return body.data.import_id;
}

async function completeUpload(id: string) {
  const response = await fetch(`${BASE}/v1/imports/${id}/complete-upload`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify({ sha256: 'a'.repeat(64) }),
  });
  expect(response.status).toBe(200);
}

async function status(id: string) {
  const response = await fetch(`${BASE}/v1/imports/${id}`, { headers: WORKSPACE });
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: Record<string, unknown> }).data;
}

function mappingBody(artifactId: string) {
  return {
    version: '1',
    source: { artifact_id: artifactId, table: 'contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [{ source: 'Email', target: 'email', transform: 'trim_lower' }],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
  };
}

async function postJson(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

// Drives a fresh import to AWAITING_APPROVAL and returns the pieces a caller
// needs for approve and execute.
async function driveToApproval(filename: string, sizeBytes: number) {
  const id = await createImport(filename, sizeBytes);
  await completeUpload(id);
  const afterProfile = await status(id); // UPLOADED -> MAPPING_PROPOSED
  expect(afterProfile.state).toBe('MAPPING_PROPOSED');
  const revision = (await status(id)).job_revision as number;
  const artifactId = afterProfile.artifact_id as string;
  const mapped = await postJson(`/v1/imports/${id}/mapping`, {
    mapping_ir: mappingBody(artifactId),
    expected_revision: revision,
  });
  expect(mapped.status).toBe(200);
  const afterMapping = await status(id);
  expect(afterMapping.state).toBe('REVIEW_REQUIRED');
  const validating = await postJson(`/v1/imports/${id}/validate`, {
    expected_revision: afterMapping.job_revision,
  });
  expect(validating.status).toBe(200);
  await status(id); // VALIDATING -> VALIDATED
  await status(id); // VALIDATED -> AWAITING_APPROVAL
  const ready = await status(id);
  expect(ready.state).toBe('AWAITING_APPROVAL');
  return { id, ready };
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
});

describe('mock import API v5', () => {
  it('rejects oversize uploads with 413 UPLOAD_TOO_LARGE', async () => {
    const response = await fetch(`${BASE}/v1/imports`, {
      method: 'POST',
      headers: headers(idem()),
      body: JSON.stringify({ filename: 'big.csv', size_bytes: MAX_UPLOAD_BYTES + 1, sha256: 'b'.repeat(64) }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UPLOAD_TOO_LARGE');
  });

  it('profiles the F02 contacts fixture with relation candidates', async () => {
    const fixture = fixtureByFilename('f02_contacts.csv');
    expect(fixture).toBeDefined();
    const id = await createImport('f02_contacts.csv', fixture!.sizeBytes);
    await completeUpload(id);
    await status(id);
    const profileResponse = await fetch(`${BASE}/v1/imports/${id}/profile`, { headers: WORKSPACE });
    expect(profileResponse.status).toBe(200);
    const profile = (await profileResponse.json()) as {
      data: {
        tables: { key: string; row_count: number; relation_candidates: { confidence: number }[] }[];
        suggested_mappings: { source: { table: string }; relationships: { source_field: string }[] }[];
      };
    };
    expect(profile.data.tables[0]?.key).toBe('contacts');
    expect(profile.data.tables[0]?.row_count).toBe(4);
    expect(profile.data.tables[0]?.relation_candidates[0]?.confidence).toBe(0.86);
    expect(profile.data.suggested_mappings[0]?.relationships[0]?.source_field).toBe('CompanyID');
  });

  it('fails malformed JSON with INVALID_JSON', async () => {
    const id = await createImport('f11_malformed.json', 40);
    await completeUpload(id);
    const statusBody = await status(id);
    expect(statusBody.state).toBe('FAILED');
    const errors = statusBody.errors as { code: string }[];
    expect(errors[0]?.code).toBe('INVALID_JSON');
  });

  it('runs the full lifecycle to COMPLETE and writes objects', async () => {
    const fixture = fixtureByFilename('f01_contacts.csv');
    const { id, ready } = await driveToApproval('f01_contacts.csv', fixture!.sizeBytes);

    const validationResponse = await fetch(`${BASE}/v1/imports/${id}/validation`, { headers: WORKSPACE });
    const validation = (await validationResponse.json()) as { data: { validation_hash: string; status: string } };
    expect(validation.data.status).toBe('VALID');

    // Stale revisions are rejected.
    const stale = await postJson(`/v1/imports/${id}/cancel`, { expected_revision: 1 });
    expect(stale.status).toBe(409);

    const approved = await postJson(`/v1/imports/${id}/approve`, {
      mapping_hash: '',
      validation_hash: validation.data.validation_hash,
    });
    expect(approved.status).toBe(409);

    const statusWithMapping = ready as { current_mapping?: { mapping_ir: unknown; mapping_hash: string } };
    expect(statusWithMapping.current_mapping?.mapping_hash).toBeTruthy();
    const goodApprove = await postJson(`/v1/imports/${id}/approve`, {
      mapping_hash: statusWithMapping.current_mapping!.mapping_hash,
      validation_hash: validation.data.validation_hash,
    });
    expect(goodApprove.status).toBe(200);
    const approval = (await goodApprove.json()) as { data: { approval_token: string } };

    const executed = await postJson(`/v1/imports/${id}/execute`, {
      approval_token: approval.data.approval_token,
    });
    expect(executed.status).toBe(200);

    let final = await status(id);
    for (let i = 0; i < 12 && final.state !== 'COMPLETE'; i += 1) {
      final = await status(id);
    }
    expect(final.state).toBe('COMPLETE');
    expect((final.counts as Record<string, number>).imported).toBe(2);

    const objectsResponse = await fetch(`${BASE}/v1/objects?type_id=${OBJECT_TYPE_IDS.contact}&limit=50`, {
      headers: WORKSPACE,
    });
    expect(objectsResponse.status).toBe(200);
    const objects = (await objectsResponse.json()) as { data: Record<string, unknown>[] };
    const names = objects.data.map((item) => (item.data as Record<string, unknown>).name);
    expect(names).toContain('Alice Chen');
    expect(names).toContain('Bob Jones');
  });

  it('requires encoding acknowledgement before validating Latin-1 files', async () => {
    const id = await createImport('f05_latin1_contacts.csv', 110);
    await completeUpload(id);
    await status(id);
    const profileResponse = await fetch(`${BASE}/v1/imports/${id}/profile`, { headers: WORKSPACE });
    const profile = (await profileResponse.json()) as { data: { warnings: string[] } };
    expect(profile.data.warnings).toContain('ENCODING_NOT_UTF8');
    const currentStatus = await status(id);
    const revision = currentStatus.job_revision as number;
    const mapped = await postJson(`/v1/imports/${id}/mapping`, {
      mapping_ir: mappingBody(currentStatus.artifact_id as string),
      expected_revision: revision,
    });
    expect(mapped.status).toBe(200);
    const afterMapping = await status(id);
    const firstRun = await postJson(`/v1/imports/${id}/validate`, {
      expected_revision: afterMapping.job_revision,
    });
    expect(firstRun.status).toBe(200);
    await status(id); // VALIDATING -> VALIDATED
    await status(id); // VALIDATED stays VALIDATED on a failed run
    const failedRun = await fetch(`${BASE}/v1/imports/${id}/validation`, { headers: WORKSPACE });
    const failedValidation = (await failedRun.json()) as {
      data: { status: string; errors: { error_code?: string }[] };
    };
    expect(failedValidation.data.status).toBe('FAILED');
    expect(failedValidation.data.errors[0]?.error_code).toBe('ENCODING_NOT_UTF8');

    // Approving a failed validation is refused.
    const refused = await postJson(`/v1/imports/${id}/approve`, {
      mapping_hash: 'x',
      validation_hash: 'y',
    });
    expect(refused.status).toBe(409);

    // Re-run validation with the acknowledgement.
    const current = await status(id);
    const secondRun = await postJson(`/v1/imports/${id}/validate`, {
      expected_revision: current.job_revision,
      acknowledge_warnings: ['ENCODING_NOT_UTF8'],
    });
    expect(secondRun.status).toBe(200);
    await status(id);
    await status(id);
    const okRun = await fetch(`${BASE}/v1/imports/${id}/validation`, { headers: WORKSPACE });
    const okValidation = (await okRun.json()) as { data: { status: string } };
    expect(okValidation.data.status).toBe('WARNINGS');
  });

  it('links contacts to companies through the relations endpoint', async () => {
    const fixture = fixtureByFilename('f02-demo.csv');
    const { id } = await driveToApproval('f02-demo.csv', fixture!.sizeBytes);
    const validationResponse = await fetch(`${BASE}/v1/imports/${id}/validation`, { headers: WORKSPACE });
    const validation = (await validationResponse.json()) as { data: { validation_hash: string } };
    const statusWithMapping = (await status(id)) as { current_mapping?: { mapping_hash: string } };
    const approved = await postJson(`/v1/imports/${id}/approve`, {
      mapping_hash: statusWithMapping.current_mapping!.mapping_hash,
      validation_hash: validation.data.validation_hash,
    });
    const approval = (await approved.json()) as { data: { approval_token: string } };
    await postJson(`/v1/imports/${id}/execute`, { approval_token: approval.data.approval_token });
    for (let i = 0; i < 12; i += 1) {
      const current = await status(id);
      if (current.state === 'COMPLETE') break;
    }

    const listOf = async (typeId: string) => {
      const response = await fetch(`${BASE}/v1/objects?type_id=${typeId}&limit=50`, { headers: WORKSPACE });
      return ((await response.json()) as { data: { id: string; data: Record<string, unknown> }[] }).data;
    };
    const companies = await listOf(OBJECT_TYPE_IDS.company);
    const contacts = await listOf(OBJECT_TYPE_IDS.contact);
    const acme = companies.find((item) => item.data.external_id === 'co-001');
    const alice = contacts.find((item) => item.data.name === 'Alice Chen');
    const bob = contacts.find((item) => item.data.name === 'Bob Jones');
    expect(acme).toBeDefined();
    expect(alice).toBeDefined();
    expect(bob).toBeDefined();

    const contactRelations = await fetch(`${BASE}/v1/objects/${alice!.id}/relations`, { headers: WORKSPACE });
    expect(contactRelations.status).toBe(200);
    const contactRels = (await contactRelations.json()) as {
      data: { relation_type_id: string; source_id: string; target_id: string }[];
    };
    expect(contactRels.data).toHaveLength(1);
    expect(contactRels.data[0]?.relation_type_id).toBe(RELATION_TYPE_IDS.contact_company);
    expect(contactRels.data[0]?.source_id).toBe(alice!.id);
    expect(contactRels.data[0]?.target_id).toBe(acme!.id);

    const companyRelations = await fetch(`${BASE}/v1/objects/${acme!.id}/relations`, { headers: WORKSPACE });
    const companyRels = (await companyRelations.json()) as { data: { source_id: string }[] };
    expect(companyRels.data.map((item) => item.source_id).sort()).toEqual([alice!.id, bob!.id].sort());

    const missing = await fetch(`${BASE}/v1/objects/does-not-exist/relations`, { headers: WORKSPACE });
    expect(missing.status).toBe(404);
  });

  it('pages rejected rows with a cursor', async () => {
    const fixture = fixtureByFilename('bulk_errors.csv');
    const { id } = await driveToApproval('bulk_errors.csv', fixture!.sizeBytes);
    const page1 = await fetch(`${BASE}/v1/imports/${id}/rejected-rows`, { headers: WORKSPACE });
    expect(page1.status).toBe(200);
    const body1 = (await page1.json()) as {
      data: { row_number: number; remediation: string }[];
      meta: { next_cursor: string | null };
    };
    expect(body1.data).toHaveLength(25);
    expect(body1.data[0]?.remediation).toContain('same email');
    expect(body1.meta.next_cursor).toBeTruthy();
    const page2 = await fetch(`${BASE}/v1/imports/${id}/rejected-rows?cursor=${body1.meta.next_cursor}`, {
      headers: WORKSPACE,
    });
    const body2 = (await page2.json()) as { data: unknown[]; meta: { next_cursor: string | null } };
    expect(body2.meta.next_cursor).toBeNull();
  });

  it('filters objects by type and search filter', async () => {
    const fixture = fixtureByFilename('f01_contacts.csv');
    const { id } = await driveToApproval('f01_contacts.csv', fixture!.sizeBytes);
    const validationResponse = await fetch(`${BASE}/v1/imports/${id}/validation`, { headers: WORKSPACE });
    const validation = (await validationResponse.json()) as { data: { validation_hash: string } };
    const statusWithMapping = (await status(id)) as { current_mapping?: { mapping_hash: string } };
    const approved = await postJson(`/v1/imports/${id}/approve`, {
      mapping_hash: statusWithMapping.current_mapping!.mapping_hash,
      validation_hash: validation.data.validation_hash,
    });
    const approval = (await approved.json()) as { data: { approval_token: string } };
    await postJson(`/v1/imports/${id}/execute`, { approval_token: approval.data.approval_token });
    for (let i = 0; i < 12; i += 1) {
      const current = await status(id);
      if (current.state === 'COMPLETE') break;
    }
    const filter = encodeURIComponent(
      JSON.stringify({ op: 'or', clauses: [{ field: 'name', cmp: 'contains', value: 'alice' }] }),
    );
    const response = await fetch(`${BASE}/v1/objects?type_id=${OBJECT_TYPE_IDS.contact}&filter=${filter}`, {
      headers: WORKSPACE,
    });
    const body = (await response.json()) as { data: { data: Record<string, unknown> }[] };
    expect(body.data).toHaveLength(1);
    expect((body.data[0]!.data as Record<string, unknown>).name).toBe('Alice Chen');
  });
});
