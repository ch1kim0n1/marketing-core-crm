import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  expectDispositionSum,
  expectLineagePerObject,
  fixtureFile,
  importToComplete,
  intentsOf,
  objectRelationCount,
  objectsOfType,
  type ImportHarness,
  type ImportSession,
} from '../harness/imports.ts';
import { contactCompanyRelationship, field, ir } from './irs.ts';

interface F04Expected {
  readonly source_rows: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly relations_created: number;
  readonly quarantined_relation_intents: number;
}

let h: ImportHarness;
let s: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({ slugs: ['f04'] });
  s = h.session('f04');
});

afterAll(async () => {
  await h.close();
});

describe('F04 orphan relation target', () => {
  it('imports the contact and quarantines only the relation intent', async () => {
    const fixture = await loadFixture('f04');
    const expected = fixture.expected as F04Expected;

    const result = await importToComplete(h, s, fixtureFile(fixture, 'f04_orphan_contacts.csv'), (artifactId) =>
      ir({
        artifactId,
        table: 'f04_orphan_contacts',
        targetType: 'contact',
        key: ['email'],
        fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
        relationships: [contactCompanyRelationship()],
      }),
    );

    expect(result.status.state).toBe('COMPLETE');
    expectDispositionSum(result.reconciliation);
    expect(result.reconciliation.parsed).toBe(expected.source_rows);
    expect(result.reconciliation.imported).toBe(expected.objects_imported);
    expect(result.reconciliation.quarantined).toBe(expected.quarantined_rows);
    expect(result.reconciliation.explicitly_skipped).toBe(expected.explicitly_skipped_rows);
    expect(result.reconciliation.relations_created).toBe(expected.relations_created);
    expect(result.reconciliation.unresolved_relations).toBe(expected.quarantined_relation_intents);
    expect(result.reconciliation.complete).toBe(true);
    expect(result.validation.unresolved_relations).toBe(expected.quarantined_relation_intents);

    const intents = await intentsOf(h, s.tenant.tenantId, result.importId);
    expect(intents).toHaveLength(expected.quarantined_relation_intents);
    expect(intents[0]?.status).toBe('QUARANTINED');
    expect(intents[0]?.error_code).toBe('MISSING_RELATION_TARGET');
    expect(intents[0]?.lookup_value).toBe('co-999');
    expect(intents[0]?.relation_id).toBeNull();

    const contacts = await objectsOfType(h, s, 'contact');
    expect(contacts).toHaveLength(expected.objects_imported);
    expect(contacts[0]?.data.email).toBe('evan@sample.example');
    expect(await objectRelationCount(h, s.tenant.tenantId)).toBe(0);

    await expectLineagePerObject(h, s.tenant.tenantId, result.importId, expected.objects_imported);
  });
});
