import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  errorCodeOf,
  expectDispositionSum,
  expectLineagePerObject,
  fixtureFile,
  importToComplete,
  objectRelationCount,
  objectsOfType,
  relationRowsOf,
  type DriveResult,
  type ImportHarness,
  type ImportSession,
} from '../harness/imports.ts';
import { companyFields, contactCompanyRelationship, field, ir } from './irs.ts';

interface F10Expected {
  readonly source_files: readonly string[];
  readonly scenario: string;
  readonly expected: {
    readonly per_tenant: {
      readonly objects_imported: number;
      readonly relations_created: number;
    };
    readonly cross_tenant_relations: number;
    readonly tenant_b_get_tenant_a_object: { readonly http_status: number };
    readonly tenant_b_list_objects_count: number;
    readonly tenant_b_get_tenant_a_import: { readonly http_status: number };
    readonly tenant_b_get_tenant_a_artifact: { readonly http_status: number };
    readonly runtime_role_query_without_app_tenant_id: string;
  };
}

let h: ImportHarness;
let expected: F10Expected;
// F10 reuses the F02 input files; only the expected manifest is F10's own.
let dataFixture: Awaited<ReturnType<typeof loadFixture>>;
const runs = new Map<string, { companies: DriveResult; contacts: DriveResult }>();

function sessionFor(slug: string): ImportSession {
  return h.session(slug);
}

async function importF02Into(slug: string): Promise<{ companies: DriveResult; contacts: DriveResult }> {
  const s = sessionFor(slug);
  const companies = await importToComplete(h, s, fixtureFile(dataFixture, 'f02_companies.csv'), (artifactId) =>
    ir({
      artifactId,
      table: 'f02_companies',
      targetType: 'company',
      key: ['external_id'],
      fields: companyFields(),
    }),
  );
  const contacts = await importToComplete(h, s, fixtureFile(dataFixture, 'f02_contacts.csv'), (artifactId) =>
    ir({
      artifactId,
      table: 'f02_contacts',
      targetType: 'contact',
      key: ['email'],
      fields: [
        field('Full Name', 'name'),
        field('Email', 'email', 'trim_lower'),
        field('Stage', 'lifecycle_stage'),
      ],
      relationships: [contactCompanyRelationship()],
    }),
  );
  return { companies, contacts };
}

beforeAll(async () => {
  expected = (await loadFixture('f10')).expected as F10Expected;
  dataFixture = await loadFixture('f02');
  h = await createImportHarness({ slugs: ['f10-a', 'f10-b'] });
  runs.set('f10-a', await importF02Into('f10-a'));
  runs.set('f10-b', await importF02Into('f10-b'));
});

afterAll(async () => {
  await h.close();
});

describe('F10 same external IDs in two tenants stay isolated', () => {
  it('imports six objects and three relations per tenant', async () => {
    for (const slug of ['f10-a', 'f10-b']) {
      const s = sessionFor(slug);
      const run = runs.get(slug);
      expect(run).toBeDefined();
      if (run === undefined) continue;
      expect(run.companies.status.state).toBe('COMPLETE');
      expect(run.contacts.status.state).toBe('COMPLETE');
      expect(run.companies.reconciliation.imported).toBe(2);
      expect(run.contacts.reconciliation.imported).toBe(4);
      expect(run.contacts.reconciliation.relations_created).toBe(
        expected.expected.per_tenant.relations_created,
      );
      expectDispositionSum(run.companies.reconciliation);
      expectDispositionSum(run.contacts.reconciliation);
      expect(await objectRelationCount(h, s.tenant.tenantId)).toBe(
        expected.expected.per_tenant.relations_created,
      );
      expect(await objectsOfType(h, s, 'company')).toHaveLength(2);
      expect(await objectsOfType(h, s, 'contact')).toHaveLength(4);
      await expectLineagePerObject(h, s.tenant.tenantId, run.companies.importId, 2);
      await expectLineagePerObject(h, s.tenant.tenantId, run.contacts.importId, 4);
      const relations = await relationRowsOf(h, s.tenant.tenantId);
      expect(relations).toHaveLength(expected.expected.per_tenant.relations_created);
      for (const relation of relations) {
        expect(relation.relation_type_key).toBe('contact_company');
      }
    }
    expect(expected.expected.cross_tenant_relations).toBe(0);
  });

  it('hides tenant A objects, imports and artifacts from tenant B', async () => {
    const a = sessionFor('f10-a');
    const b = sessionFor('f10-b');
    const runA = runs.get('f10-a');
    expect(runA).toBeDefined();
    if (runA === undefined) return;

    const aContacts = await objectsOfType(h, a, 'contact');
    const aObject = aContacts[0];
    expect(aObject).toBeDefined();
    if (aObject === undefined) return;

    const objectRead = await h.call(b, 'GET', `/v1/objects/${aObject.id}`);
    expect(objectRead.statusCode).toBe(expected.expected.tenant_b_get_tenant_a_object.http_status);
    expect(errorCodeOf(objectRead)).toBe('NOT_FOUND');

    const bObjects = await objectsOfType(h, b, 'contact');
    const bCompanies = await objectsOfType(h, b, 'company');
    expect(bObjects.length + bCompanies.length).toBe(expected.expected.tenant_b_list_objects_count);
    expect(bObjects.some((object) => object.id === aObject.id)).toBe(false);

    const importRead = await h.call(b, 'GET', `/v1/imports/${runA.contacts.importId}`);
    expect(importRead.statusCode).toBe(expected.expected.tenant_b_get_tenant_a_import.http_status);
    expect(errorCodeOf(importRead)).toBe('NOT_FOUND');

    const artifactRead = await h.call(b, 'GET', `/v1/imports/${runA.contacts.artifactId}`);
    expect(artifactRead.statusCode).toBe(expected.expected.tenant_b_get_tenant_a_artifact.http_status);
    expect(errorCodeOf(artifactRead)).toBe('NOT_FOUND');

    // Tenant B's own relations never point at tenant A objects.
    const bRelations = await relationRowsOf(h, b.tenant.tenantId);
    const aObjectIds = new Set([...aContacts.map((o) => o.id), ...(await objectsOfType(h, a, 'company')).map((o) => o.id)]);
    for (const relation of bRelations) {
      expect(aObjectIds.has(relation.source_id)).toBe(false);
      expect(aObjectIds.has(relation.target_id)).toBe(false);
    }
  });

  it('the runtime role sees zero rows without a tenant context', async () => {
    const { rows } = await h.db.runtime.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.objects',
    );
    expect(rows[0]?.n).toBe(0);
    const { rows: relationRows } = await h.db.runtime.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.object_relations',
    );
    expect(relationRows[0]?.n).toBe(0);
  });
});
