import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildExportArchive } from '../../../apps/api/src/exports/build.ts';
import { readZip } from '../../../apps/api/src/exports/zip.ts';
import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  fixtureFile,
  importToComplete,
  objectsOfType,
  type ImportHarness,
  type ImportSession,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

// M7 round trip: import F01 into workspace A, export A as a csv_bundle, import the
// exported contact file into a clean workspace B, and compare the two workspaces.
// This proves the export is not a dead end: what leaves the product can come back in.

let h: ImportHarness;
let a: ImportSession;
let b: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['rt-a', 'rt-b'] });
  a = h.session('rt-a');
  b = h.session('rt-b');
});

afterAll(async () => {
  await h.close();
});

describe('export to clean workspace round trip', () => {
  it('re-imports an exported contact file with the same data and no loss', async () => {
    const fixture = await loadFixture('f01');
    const original = fixtureFile(fixture, 'f01_contacts.csv');
    const first = await importToComplete(h, a, original, (artifactId) =>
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
    expect(first.status.state).toBe('COMPLETE');
    const sourceContacts = await objectsOfType(h, a, 'contact');
    expect(sourceContacts.length).toBeGreaterThan(0);

    const built = await buildExportArchive(
      h.handle,
      { tenantId: a.tenant.tenantId, principalId: a.tenant.principalId, requestId: 'rt-export', capabilities: new Set<never>() },
      {
        id: 'rt-export',
        tenantId: a.tenant.tenantId,
        format: 'csv_bundle',
        includeSchema: true,
        includeRelations: true,
        createdAt: new Date().toISOString(),
      },
    );
    const entries = new Map(readZip(built.zip).map((entry) => [entry.name, entry.bytes]));
    for (const file of built.manifest.files) {
      const bytes = entries.get(file.name);
      expect(bytes, `${file.name} present`).toBeDefined();
      expect(createHash('sha256').update(bytes as Uint8Array).digest('hex')).toBe(file.sha256);
    }
    expect(built.manifest.record_counts['contact']).toBe(sourceContacts.length);

    const contactCsv = entries.get('contact.csv');
    expect(contactCsv).toBeDefined();
    const second = await importToComplete(
      h,
      b,
      { bytes: contactCsv as Uint8Array, filename: 'contact.csv' },
      (artifactId) =>
        ir({
          artifactId,
          table: 'contact',
          targetType: 'contact',
          key: ['email'],
          fields: [
            field('name', 'name'),
            field('email', 'email', 'trim_lower'),
            field('lifecycle_stage', 'lifecycle_stage'),
          ],
        }),
    );
    expect(second.status.state).toBe('COMPLETE');
    expect(second.reconciliation.parsed).toBe(sourceContacts.length);
    expect(second.reconciliation.imported).toBe(sourceContacts.length);
    expect(second.reconciliation.quarantined).toBe(0);

    const copied = await objectsOfType(h, b, 'contact');
    const pick = (list: typeof copied) =>
      list
        .map((c) => ({ name: c.data.name, email: c.data.email, lifecycle_stage: c.data.lifecycle_stage ?? null }))
        .sort((x, y) => String(x.email).localeCompare(String(y.email)));
    expect(pick(copied)).toEqual(pick(sourceContacts));
  });
});
