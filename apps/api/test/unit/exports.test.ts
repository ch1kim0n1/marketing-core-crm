import { createHash } from 'node:crypto';

import type { TenantContext } from '@bc/contracts';
import { describe, expect, it } from 'vitest';

import {
  buildExportArchive,
  csvCell,
  type ExportJobSpec,
} from '../../src/exports/build.ts';
import { readZip } from '../../src/exports/zip.ts';
import { createMemoryStore } from '../fakes/memory-store.ts';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const CTX: TenantContext = {
  tenantId: TENANT,
  principalId: PRINCIPAL,
  requestId: 'req-test',
  capabilities: new Set(['object:read', 'object:create', 'schema:write', 'relation:create']),
};

function spec(overrides: Partial<ExportJobSpec> = {}): ExportJobSpec {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    tenantId: TENANT,
    format: 'jsonl',
    includeSchema: true,
    includeRelations: true,
    createdAt: '2026-01-02T03:04:05.000Z',
    ...overrides,
  };
}

function deps(store: ReturnType<typeof createMemoryStore>) {
  return {
    uow: store.uow,
    objectTypes: store.objectTypes,
    objects: store.objects,
    relations: store.relations,
    relationTypes: store.relationTypes,
  };
}

async function seedContact(store: ReturnType<typeof createMemoryStore>, name: string) {
  const type = await store.uow.withTenant(CTX, async (tx) => {
    const draft = await store.objectTypes.createDraft(tx, {
      key: 'contact',
      schema_json: { required: ['name'], properties: { name: { type: 'string' }, email: { type: 'string' } } },
    });
    return store.objectTypes.publish(tx, draft.id, draft.version);
  });
  return store.uow.withTenant(CTX, (tx) =>
    store.objects.create(tx, { type_id: type.id, data: { name, email: `${name}@example.com` } }),
  );
}

function zipFiles(zip: Uint8Array): Map<string, Uint8Array> {
  return new Map(readZip(zip).map((entry) => [entry.name, entry.bytes]));
}

function fileText(files: Map<string, Uint8Array>, name: string): string {
  const bytes = files.get(name);
  expect(bytes, `missing ${name}`).toBeDefined();
  return new TextDecoder().decode(bytes);
}

describe('csvCell', () => {
  it('quotes cells containing commas, quotes or newlines per RFC 4180', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell('cr\rhere')).toBe('"cr\rhere"');
    expect(csvCell('\rleading')).toBe('"\'\rleading"');
  });

  it('prefixes formula-like values with an apostrophe', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+cmd')).toBe("'+cmd");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@mention')).toBe("'@mention");
    expect(csvCell('\tTabbed')).toBe("'\tTabbed");
    expect(csvCell('\rReturn')).toBe('"\'\rReturn"');
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell('normal')).toBe('normal');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(null)).toBe('');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
  });
});

describe('buildExportArchive jsonl', () => {
  it('writes objects.jsonl, relations.jsonl, schema.json and a truthful manifest', async () => {
    const store = createMemoryStore();
    const contact = await seedContact(store, 'Ada');
    const companyType = await store.uow.withTenant(CTX, async (tx) => {
      const draft = await store.objectTypes.createDraft(tx, {
        key: 'company',
        schema_json: { required: ['name'], properties: { name: { type: 'string' } } },
      });
      return store.objectTypes.publish(tx, draft.id, draft.version);
    });
    const company = await store.uow.withTenant(CTX, (tx) =>
      store.objects.create(tx, { type_id: companyType.id, data: { name: 'Acme' } }),
    );
    const relationTypeId = '77777777-7777-4777-8777-777777777777';
    store.seedRelationType(TENANT, 'deal_contact', relationTypeId);
    await store.uow.withTenant(CTX, (tx) =>
      store.relations.create(tx, {
        relation_type_id: relationTypeId,
        source_id: contact.id,
        target_id: company.id,
      }),
    );

    const built = await buildExportArchive(deps(store), CTX, spec());
    const files = zipFiles(built.zip);
    expect([...files.keys()].sort()).toEqual([
      'manifest.json',
      'objects.jsonl',
      'relations.jsonl',
      'schema.json',
    ]);

    const objectsLines = fileText(files, 'objects.jsonl').trim().split('\n');
    expect(objectsLines).toHaveLength(2);
    const parsed = objectsLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((row) => row.type).sort()).toEqual(['company', 'contact']);
    const contactRow = parsed.find((row) => row.id === contact.id);
    expect(contactRow?.version).toBe(1);
    expect(contactRow?.created_at).toBeTruthy();
    expect((contactRow?.data as Record<string, unknown>).name).toBe('Ada');

    const relationsLines = fileText(files, 'relations.jsonl').trim().split('\n');
    expect(relationsLines).toHaveLength(1);
    const relation = JSON.parse(relationsLines[0] as string) as Record<string, unknown>;
    expect(relation.source_id).toBe(contact.id);
    expect(relation.target_id).toBe(company.id);
    expect(relation.relation_type).toBe('77777777-7777-4777-8777-777777777777');
    expect(relation.relation_type_key).toBe('deal_contact');

    const manifest = JSON.parse(fileText(files, 'manifest.json')) as {
      export_id: string;
      workspace_id: string;
      format: string;
      schema_versions: Record<string, number>;
      record_counts: Record<string, number>;
      relation_count: number;
      files: Array<{ name: string; sha256: string; bytes: number }>;
    };
    expect(manifest.export_id).toBe(spec().id);
    expect(manifest.workspace_id).toBe(TENANT);
    expect(manifest.format).toBe('jsonl');
    expect(manifest.record_counts).toEqual({ company: 1, contact: 1 });
    expect(manifest.schema_versions).toEqual({ company: 1, contact: 1 });
    expect(manifest.relation_count).toBe(1);
    expect(manifest.files.map((file) => file.name).sort()).toEqual([
      'objects.jsonl',
      'relations.jsonl',
      'schema.json',
    ]);
    for (const file of manifest.files) {
      const bytes = files.get(file.name);
      expect(bytes).toBeDefined();
      expect(file.bytes).toBe(bytes?.byteLength);
      expect(file.sha256).toBe(createHash('sha256').update(bytes as Uint8Array).digest('hex'));
    }
    expect(built.manifest).toEqual(manifest);
  });

  it('omits relations.jsonl and schema.json when not requested', async () => {
    const store = createMemoryStore();
    await seedContact(store, 'Grace');
    const built = await buildExportArchive(
      deps(store),
      CTX,
      spec({ includeSchema: false, includeRelations: false }),
    );
    const files = zipFiles(built.zip);
    expect([...files.keys()].sort()).toEqual(['manifest.json', 'objects.jsonl']);
    const manifest = JSON.parse(fileText(files, 'manifest.json')) as {
      relation_count: number;
      record_counts: Record<string, number>;
    };
    expect(manifest.relation_count).toBe(0);
    expect(manifest.record_counts).toEqual({ contact: 1 });
  });
});

describe('buildExportArchive csv_bundle', () => {
  it('writes one csv per type key plus relations.csv and schema.json', async () => {
    const store = createMemoryStore();
    const contact = await seedContact(store, 'Linus');
    const companyType = await store.uow.withTenant(CTX, async (tx) => {
      const draft = await store.objectTypes.createDraft(tx, {
        key: 'company',
        schema_json: { required: ['name'], properties: { name: { type: 'string' } } },
      });
      return store.objectTypes.publish(tx, draft.id, draft.version);
    });
    const company = await store.uow.withTenant(CTX, (tx) =>
      store.objects.create(tx, { type_id: companyType.id, data: { name: '=ACME' } }),
    );
    const relationTypeId = '77777777-7777-4777-8777-777777777777';
    store.seedRelationType(TENANT, 'deal_contact', relationTypeId);
    await store.uow.withTenant(CTX, (tx) =>
      store.relations.create(tx, {
        relation_type_id: relationTypeId,
        source_id: contact.id,
        target_id: company.id,
      }),
    );

    const built = await buildExportArchive(
      deps(store),
      CTX,
      spec({ format: 'csv_bundle' }),
    );
    const files = zipFiles(built.zip);
    expect([...files.keys()].sort()).toEqual([
      'company.csv',
      'contact.csv',
      'manifest.json',
      'relations.csv',
      'schema.json',
    ]);

    const contactCsv = fileText(files, 'contact.csv');
    const [header, ...rows] = contactCsv.trimEnd().split('\n');
    expect(header).toBe('id,email,name');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('Linus');
    expect(rows[0]).toContain('Linus@example.com');

    const companyCsv = fileText(files, 'company.csv');
    expect(companyCsv).toContain("'=ACME");

    const relationsCsv = fileText(files, 'relations.csv');
    expect(relationsCsv.trimEnd().split('\n')).toEqual([
      'relation_type,relation_type_key,source_id,target_id',
      `77777777-7777-4777-8777-777777777777,deal_contact,${contact.id},${company.id}`,
    ]);

    const manifest = JSON.parse(fileText(files, 'manifest.json')) as {
      format: string;
      record_counts: Record<string, number>;
    };
    expect(manifest.format).toBe('csv_bundle');
    expect(manifest.record_counts).toEqual({ company: 1, contact: 1 });
  });
});
