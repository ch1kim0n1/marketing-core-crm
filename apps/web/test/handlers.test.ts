// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { server } from '../src/mocks/node.ts';
import { MAX_UPLOAD_BYTES, resetMockImports } from '../src/mocks/handlers.ts';
import { fixtureByFilename } from '../src/mocks/fixtures.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': '00000000-0000-4000-8000-00000000aa01' };

function idem(): { 'Idempotency-Key': string } {
  return { 'Idempotency-Key': crypto.randomUUID() };
}

async function createImport(filename: string, sizeBytes: number): Promise<string> {
  const response = await fetch(`${BASE}/v1/imports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
    body: JSON.stringify({ filename, size_bytes: sizeBytes, sha256: 'a'.repeat(64) }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: { import_id: string } };
  return body.data.import_id;
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockImports();
});

describe('mock import API', () => {
  it('rejects oversize uploads with 413 UPLOAD_TOO_LARGE', async () => {
    const response = await fetch(`${BASE}/v1/imports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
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
    const done = await fetch(`${BASE}/v1/imports/${id}/complete-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
      body: JSON.stringify({ sha256: 'a'.repeat(64) }),
    });
    expect(done.status).toBe(200);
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
    await fetch(`${BASE}/v1/imports/${id}/complete-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
      body: JSON.stringify({ sha256: 'a'.repeat(64) }),
    });
    const response = await fetch(`${BASE}/v1/imports/${id}/profile`, { headers: WORKSPACE });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('INVALID_JSON');
    const status = await fetch(`${BASE}/v1/imports/${id}`, { headers: WORKSPACE });
    const statusBody = (await status.json()) as { data: { state: string } };
    expect(statusBody.data.state).toBe('FAILED');
  });

  it('requires encoding acknowledgement before mapping Latin-1 files', async () => {
    const id = await createImport('f05_latin1_contacts.csv', 110);
    await fetch(`${BASE}/v1/imports/${id}/complete-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
      body: JSON.stringify({ sha256: 'a'.repeat(64) }),
    });
    const profileResponse = await fetch(`${BASE}/v1/imports/${id}/profile`, { headers: WORKSPACE });
    const profile = (await profileResponse.json()) as { data: { warnings: string[] } };
    expect(profile.data.warnings).toContain('ENCODING_NOT_UTF8');

    const mappingBody = {
      mapping_ir: {
        version: '1',
        source: { artifact_id: id, table: 'contacts' },
        target_type: 'contact',
        target_type_version: 1,
        key: ['email'],
        fields: [{ source: 'Email', target: 'email', transform: 'trim_lower' }],
        relationships: [],
        on_duplicate: 'review',
        unmatched_relation: 'quarantine',
      },
      expected_revision: 0,
    };
    const denied = await fetch(`${BASE}/v1/imports/${id}/mapping`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
      body: JSON.stringify(mappingBody),
    });
    expect(denied.status).toBe(422);

    const allowed = await fetch(`${BASE}/v1/imports/${id}/mapping`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
      body: JSON.stringify({ ...mappingBody, encoding_ack: 'windows-1252' }),
    });
    expect(allowed.status).toBe(200);
  });

  it('restores state across reads for refresh recovery', async () => {
    const id = await createImport('f01_contacts.csv', 96);
    await fetch(`${BASE}/v1/imports/${id}/complete-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...WORKSPACE, ...idem() },
      body: JSON.stringify({ sha256: 'a'.repeat(64) }),
    });
    const status = await fetch(`${BASE}/v1/imports/${id}`, { headers: WORKSPACE });
    const body = (await status.json()) as { data: { state: string; stage_progress: number } };
    expect(body.data.state).toBe('PROFILE_READY');
    expect(body.data.stage_progress).toBe(0.4);
  });
});
