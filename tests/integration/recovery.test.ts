import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from './harness/fixtures.ts';
import {
  createImportHarness,
  fixtureFile,
  importToComplete,
  objectsOfType,
  startImport,
  type ImportHarness,
  type ImportSession,
} from './harness/imports.ts';
import { field, ir } from './imports/irs.ts';

// M9 recovery: import history, restore one archived record, roll back a finished import.

let h: ImportHarness;
let a: ImportSession;
let b: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['rec-a', 'rec-b'] });
  a = h.session('rec-a');
  b = h.session('rec-b');
});

afterAll(async () => {
  await h.close();
});

const post = (s: ImportSession, path: string) =>
  h.call(s, 'POST', path, { idemKey: `k-${randomUUID()}` });

async function importF01(s: ImportSession) {
  const fixture = await loadFixture('f01');
  return importToComplete(h, s, fixtureFile(fixture, 'f01_contacts.csv'), (artifactId) =>
    ir({
      artifactId,
      table: 'f01_contacts',
      targetType: 'contact',
      key: ['email'],
      fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower'), field('Stage', 'lifecycle_stage')],
    }),
  );
}

describe('recovery', () => {
  it('lists imports, restores an archived record, and rolls back an import once', async () => {
    const run = await importF01(a);
    const listed = await h.call(a, 'GET', '/v1/imports?limit=5');
    expect(listed.statusCode).toBe(200);
    const row = (listed.json().data as Array<{ id: string; state: string; filename: string; rolled_back_at: string | null }>).find((i) => i.id === run.importId);
    expect(row).toMatchObject({ state: 'COMPLETE', filename: 'f01_contacts.csv', rolled_back_at: null });

    // Other workspaces never see it.
    const otherList = await h.call(b, 'GET', '/v1/imports');
    expect((otherList.json().data as Array<{ id: string }>).some((i) => i.id === run.importId)).toBe(false);

    // Archive one record, then restore it.
    const contacts = await objectsOfType(h, a, 'contact');
    const total = contacts.length;
    const first = contacts[0]!;
    const archived = await h.call(a, 'DELETE', `/v1/objects/${first.id}`, { body: { expected_version: first.version }, idemKey: `k-${randomUUID()}` });
    expect(archived.statusCode).toBe(200);
    expect(await objectsOfType(h, a, 'contact')).toHaveLength(total - 1);
    const restored = await post(a, `/v1/objects/${first.id}/restore`);
    expect(restored.statusCode).toBe(200);
    expect(restored.json().data.id).toBe(first.id);
    expect(await objectsOfType(h, a, 'contact')).toHaveLength(total);
    // Restoring an active record is a no-op, and another workspace cannot reach it.
    expect((await post(a, `/v1/objects/${first.id}/restore`)).statusCode).toBe(200);
    expect((await post(b, `/v1/objects/${first.id}/restore`)).statusCode).toBe(404);

    // Edit one record after the import: rollback must keep it.
    const edited = (await objectsOfType(h, a, 'contact'))[1]!;
    const patch = await h.call(a, 'PATCH', `/v1/objects/${edited.id}`, {
      body: { expected_version: edited.version, patch: { name: 'Edited After Import' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(patch.statusCode).toBe(200);

    // Other workspaces cannot roll it back.
    expect((await post(b, `/v1/imports/${run.importId}/rollback`)).statusCode).toBe(404);

    const rolled = await post(a, `/v1/imports/${run.importId}/rollback`);
    expect(rolled.statusCode).toBe(200);
    const result = rolled.json().data as { archived: number; kept: number };
    // The restored record and the edited one both changed after the import, so both stay.
    expect(result.archived).toBe(total - 2);
    expect(result.kept).toBe(2);
    const left = await objectsOfType(h, a, 'contact');
    expect(left).toHaveLength(2);
    expect(left.some((c) => c.data.name === 'Edited After Import')).toBe(true);

    // Second call returns the first answer and changes nothing.
    const again = await post(a, `/v1/imports/${run.importId}/rollback`);
    expect(again.json().data).toEqual(rolled.json().data);
    const after = (await h.call(a, 'GET', '/v1/imports')).json().data as Array<{ id: string; rolled_back_at: string | null }>;
    expect(after.find((i) => i.id === run.importId)?.rolled_back_at).not.toBeNull();

    // The rollback is in the audit log.
    const audit = await h.call(a, 'GET', `/v1/audit?resource_id=${run.importId}`);
    expect(JSON.stringify(audit.json())).toContain('import');
  });

  it('refuses to roll back an import that has not finished', async () => {
    const fixture = await loadFixture('f01');
    const created = await startImport(h, a, fixtureFile(fixture, 'f01_contacts.csv'));
    const res = await post(a, `/v1/imports/${created.importId}/rollback`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_IMPORT_STATE');
  });
});
