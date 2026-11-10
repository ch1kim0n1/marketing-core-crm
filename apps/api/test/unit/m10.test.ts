import { describe, expect, it } from 'vitest';

import type {
  ObjectLineage,
  ObjectRecord,
  ObjectVersion,
  Relation,
} from '@bc/contracts';

import {
  createFixedWindowLimiter,
  parseApiKeyToken,
  verifyApiKeyToken,
  API_KEY_RATE_LIMIT,
} from '../../src/api-key-auth.ts';
import {
  buildHistoryEntries,
  buildLineageFields,
  buildObjectGraph,
  historyComplete,
} from '../../src/history.ts';
import { isSafeWebhookUrl } from '../../src/webhook-url.ts';
import type { ApiDeps } from '../../src/routes.ts';

const OBJECT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';

function version(
  v: number,
  change: ObjectVersion['change'],
  data: Record<string, unknown>,
): ObjectVersion {
  return {
    object_id: OBJECT_ID,
    version: v,
    data,
    change,
    actor_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    created_at: `2026-01-0${v}T00:00:00.000Z`,
  };
}

describe('buildHistoryEntries', () => {
  it('lists every field with before null on the created entry', () => {
    const entries = buildHistoryEntries([version(1, 'created', { name: 'Ada', email: 'a@x.com' })]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.change).toBe('created');
    expect(entries[0]?.changes).toEqual([
      { field: 'email', before: null, after: 'a@x.com' },
      { field: 'name', before: null, after: 'Ada' },
    ]);
  });

  it('lists only changed fields on an updated entry', () => {
    const entries = buildHistoryEntries([
      version(2, 'updated', { name: 'Ada', email: 'new@x.com' }),
      version(1, 'created', { name: 'Ada', email: 'a@x.com' }),
    ]);
    expect(entries[0]?.version).toBe(2);
    expect(entries[0]?.changes).toEqual([
      { field: 'email', before: 'a@x.com', after: 'new@x.com' },
    ]);
    expect(entries[1]?.changes).toHaveLength(2);
  });

  it('reports a removed field as after null', () => {
    const entries = buildHistoryEntries([
      version(2, 'updated', { name: 'Ada' }),
      version(1, 'created', { name: 'Ada', nickname: 'Ace' }),
    ]);
    expect(entries[0]?.changes).toEqual([{ field: 'nickname', before: 'Ace', after: null }]);
  });

  it('gives archived and restored entries empty changes', () => {
    const entries = buildHistoryEntries([
      version(3, 'archived', { name: 'Ada' }),
      version(2, 'restored', { name: 'Ada' }),
      version(1, 'created', { name: 'Ada' }),
    ]);
    expect(entries[0]?.changes).toEqual([]);
    expect(entries[1]?.changes).toEqual([]);
  });

  it('sorts newest first regardless of input order', () => {
    const entries = buildHistoryEntries([
      version(1, 'created', { a: 1 }),
      version(3, 'updated', { a: 3 }),
      version(2, 'updated', { a: 2 }),
    ]);
    expect(entries.map((entry) => entry.version)).toEqual([3, 2, 1]);
  });
});

describe('historyComplete', () => {
  it('is true only when the oldest stored version is created', () => {
    expect(historyComplete([version(2, 'updated', {}), version(1, 'created', {})])).toBe(true);
    expect(historyComplete([version(2, 'snapshot', {}), version(1, 'snapshot', {})])).toBe(false);
    expect(historyComplete([])).toBe(false);
  });
});

describe('buildLineageFields', () => {
  const lineage: ObjectLineage = {
    import_id: '33333333-3333-4333-8333-333333333333',
    filename: 'contacts.csv',
    artifact_sha256: 'a'.repeat(64),
    table_key: 'contacts',
    row_number: 7,
    mapping_revision: 2,
    imported_at: '2026-01-01T00:00:00.000Z',
    field_sources: { email: 'Email Address', age: 'Age' },
    source_row: {
      'Email Address': 'ada@example.com',
      Age: 41,
      Unmapped: 'raw value',
    },
  };
  const versions = [
    version(2, 'updated', { email: 'ada@example.com', age: 42, extra: 'new' }),
    version(1, 'created', { email: 'ada@example.com', age: 41 }),
  ];

  it('marks fields changed since import by comparing created data to current', () => {
    const fields = buildLineageFields(
      { email: 'ada@example.com', age: 42, extra: 'new' },
      lineage,
      versions,
    );
    const byName = new Map(fields.map((field) => [field.field, field]));
    expect(byName.get('email')?.changed_since_import).toBe(false);
    expect(byName.get('age')?.changed_since_import).toBe(true);
    expect(byName.get('extra')?.changed_since_import).toBe(true);
    expect(byName.get('age')?.imported_value).toBe(41);
    expect(byName.get('age')?.current_value).toBe(42);
  });

  it('resolves source columns and falls back to the field name', () => {
    const fields = buildLineageFields({ email: 'x', extra: 'y' }, lineage, versions);
    const byName = new Map(fields.map((field) => [field.field, field]));
    expect(byName.get('email')?.source_column).toBe('Email Address');
    expect(byName.get('email')?.source_value).toBe('ada@example.com');
    expect(byName.get('extra')?.source_column).toBeNull();
    expect(byName.get('extra')?.source_value).toBeNull();
  });

  it('cuts string source values at 200 characters', () => {
    const longLineage: ObjectLineage = {
      ...lineage,
      field_sources: { blob: 'Raw' },
      source_row: { Raw: 'x'.repeat(500) },
    };
    const fields = buildLineageFields({ blob: 'v' }, longLineage, versions);
    const sourceValue = fields.find((field) => field.field === 'blob')?.source_value;
    expect(typeof sourceValue).toBe('string');
    expect((sourceValue as string).length).toBe(200);
  });

  it('reports the newest version where each field changed', () => {
    const fields = buildLineageFields({ email: 'ada@example.com', age: 42 }, lineage, versions);
    const byName = new Map(fields.map((field) => [field.field, field]));
    expect(byName.get('age')?.last_changed_at).toBe('2026-01-02T00:00:00.000Z');
    expect(byName.get('email')?.last_changed_at).toBe('2026-01-01T00:00:00.000Z');
    expect(byName.get('age')?.last_changed_by).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  });

  it('never marks changed_since_import without a source', () => {
    const fields = buildLineageFields({ a: 1 }, null, versions);
    expect(fields.every((field) => !field.changed_since_import)).toBe(true);
    expect(fields.every((field) => field.source_column === null)).toBe(true);
  });
});

function record(id: string, data: Record<string, unknown> = {}): ObjectRecord {
  return {
    id,
    tenant_id: TENANT,
    type_id: '44444444-4444-4444-8444-444444444444',
    data,
    version: 1,
    source_ref: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    deleted_at: null,
  };
}

function relation(id: string, sourceId: string, targetId: string): Relation {
  return {
    id,
    relation_type_id: '55555555-5555-4555-8555-555555555555',
    source_id: sourceId,
    target_id: targetId,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

const ID_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const ID_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const ID_C = 'cccccccc-0000-4000-8000-00000000000c';

function graphFetchers(options: {
  relations: Record<string, Relation[]>;
  objects: Record<string, ObjectRecord | null>;
}) {
  return {
    async listRelations(objectId: string) {
      return options.relations[objectId] ?? [];
    },
    async getObject(id: string) {
      return options.objects[id] ?? null;
    },
    typeKey(typeId: string) {
      return typeId === '44444444-4444-4444-8444-444444444444' ? 'contact' : null;
    },
    relationTypeKey(relationTypeId: string) {
      return relationTypeId === '55555555-5555-4555-8555-555555555555' ? 'deal_contact' : null;
    },
  };
}

describe('buildObjectGraph', () => {
  it('walks one level at depth 1 and two at depth 2', async () => {
    // root - A - B chain, plus root - C leaf.
    const objects: Record<string, ObjectRecord | null> = {
      [OBJECT_ID]: record(OBJECT_ID, { name: 'Root' }),
      [ID_A]: record(ID_A, { title: 'Alpha' }),
      [ID_B]: record(ID_B, { email: 'b@example.com' }),
      [ID_C]: record(ID_C, {}),
    };
    const relations: Record<string, Relation[]> = {
      [OBJECT_ID]: [relation('r1', OBJECT_ID, ID_A), relation('r2', OBJECT_ID, ID_C)],
      [ID_A]: [relation('r3', ID_A, ID_B)],
      [ID_C]: [],
    };
    const fetchers = graphFetchers({ relations, objects });

    const depth1 = await buildObjectGraph(objects[OBJECT_ID] as ObjectRecord, 1, fetchers);
    expect(depth1.nodes.map((node) => node.id).sort()).toEqual(
      [OBJECT_ID, ID_A, ID_C].sort(),
    );
    expect(depth1.nodes.find((node) => node.id === ID_B)).toBeUndefined();
    expect(depth1.edges.map((edge) => edge.id).sort()).toEqual(['r1', 'r2']);
    expect(depth1.truncated).toBe(false);

    const depth2 = await buildObjectGraph(objects[OBJECT_ID] as ObjectRecord, 2, fetchers);
    expect(depth2.nodes.map((node) => node.id)).toContain(ID_B);
    const bNode = depth2.nodes.find((node) => node.id === ID_B);
    expect(bNode?.depth).toBe(2);
    expect(bNode?.label).toBe('b@example.com');
    expect(depth2.edges.map((edge) => edge.id).sort()).toEqual(['r1', 'r2', 'r3']);
    expect(depth2.edges[0]?.relation_type).toBe('deal_contact');
  });

  it('excludes archived and missing objects and their edges', async () => {
    const objects: Record<string, ObjectRecord | null> = {
      [OBJECT_ID]: record(OBJECT_ID, { name: 'Root' }),
      [ID_A]: null, // archived or deleted
      [ID_B]: record(ID_B, { name: 'Beta' }),
    };
    const relations: Record<string, Relation[]> = {
      [OBJECT_ID]: [relation('r1', OBJECT_ID, ID_A), relation('r2', OBJECT_ID, ID_B)],
      [ID_B]: [relation('r3', ID_B, ID_A)],
    };
    const graph = await buildObjectGraph(
      objects[OBJECT_ID] as ObjectRecord,
      2,
      graphFetchers({ relations, objects }),
    );
    expect(graph.nodes.map((node) => node.id).sort()).toEqual([OBJECT_ID, ID_B].sort());
    expect(graph.edges.map((edge) => edge.id).sort()).toEqual(['r2']);
  });

  it('caps the graph at 100 nodes and sets truncated', async () => {
    const objects: Record<string, ObjectRecord | null> = {
      [OBJECT_ID]: record(OBJECT_ID, { name: 'Root' }),
    };
    const relations: Relation[] = [];
    for (let index = 0; index < 105; index += 1) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      objects[id] = record(id, { name: `Node ${index}` });
      relations.push(relation(`rel-${index}`, OBJECT_ID, id));
    }
    const relationsMap: Record<string, Relation[]> = { [OBJECT_ID]: relations };
    const graph = await buildObjectGraph(
      objects[OBJECT_ID] as ObjectRecord,
      1,
      graphFetchers({ relations: relationsMap, objects }),
    );
    expect(graph.nodes).toHaveLength(100);
    expect(graph.truncated).toBe(true);
  });

  it('does not set truncated when exactly 100 nodes are reachable', async () => {
    const objects: Record<string, ObjectRecord | null> = {
      [OBJECT_ID]: record(OBJECT_ID, { name: 'Root' }),
    };
    const relations: Relation[] = [];
    for (let index = 0; index < 99; index += 1) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      objects[id] = record(id, {});
      relations.push(relation(`rel-${index}`, OBJECT_ID, id));
    }
    const graph = await buildObjectGraph(
      objects[OBJECT_ID] as ObjectRecord,
      1,
      graphFetchers({ relations: { [OBJECT_ID]: relations }, objects }),
    );
    expect(graph.nodes).toHaveLength(100);
    expect(graph.truncated).toBe(false);
  });

  it('falls back to the id prefix when no label field exists', async () => {
    const graph = await buildObjectGraph(
      record(OBJECT_ID, {}),
      1,
      graphFetchers({ relations: {}, objects: { [OBJECT_ID]: record(OBJECT_ID, {}) } }),
    );
    expect(graph.nodes[0]?.label).toBe(OBJECT_ID.slice(0, 8));
    expect(graph.nodes[0]?.type).toBe('contact');
    expect(graph.nodes[0]?.depth).toBe(0);
  });
});

describe('isSafeWebhookUrl', () => {
  const blocked = [
    'http://127.0.0.1/hook',
    'http://localhost/hook',
    'http://app.localhost/hook',
    'https://10.0.0.5/hook',
    'https://192.168.1.10/hook',
    'https://172.16.0.1/hook',
    'https://172.31.255.1/hook',
    'https://169.254.169.254/latest',
    'https://0.0.0.0/hook',
    'https://[::1]/hook',
    'https://[fe80::1]/hook',
    'https://[fd12::1]/hook',
    'https://user:pass@example.com/hook',
    'https://user@example.com/hook',
    'ftp://example.com/hook',
    'not a url',
    'https://metadata.google.internal/computeMetadata',
  ];
  for (const url of blocked) {
    it(`blocks ${url}`, () => {
      expect(isSafeWebhookUrl(url, false).ok).toBe(false);
      expect(isSafeWebhookUrl(url, true).ok).toBe(false);
    });
  }

  it('allows public https URLs', () => {
    for (const url of [
      'https://example.com/hook',
      'https://hooks.example.com:8443/path?q=1',
      'https://8.8.8.8/hook',
    ]) {
      expect(isSafeWebhookUrl(url, false).ok).toBe(true);
    }
  });

  it('allows http only when insecure is enabled', () => {
    expect(isSafeWebhookUrl('http://example.com/hook', false).ok).toBe(false);
    expect(isSafeWebhookUrl('http://example.com/hook', true).ok).toBe(true);
    // Insecure mode does not unlock private addresses.
    expect(isSafeWebhookUrl('http://192.168.1.1/hook', true).ok).toBe(false);
  });
});

describe('parseApiKeyToken', () => {
  const keyId = '0123456789abcdef';
  const secret = 'A'.repeat(43);

  it('parses a well formed token', () => {
    expect(parseApiKeyToken(`bck_${keyId}_${secret}`)).toEqual({
      keyId,
      secret,
    });
  });

  it('rejects malformed tokens', () => {
    for (const token of [
      'bck_',
      `bck_${keyId}`,
      `bck_${keyId}_short`,
      `bck_${keyId}_${secret}x`,
      `bck_${'G'.repeat(16)}_${secret}`,
      `bck_${keyId}_${'!'.repeat(43)}`,
      `BCK_${keyId}_${secret}`,
      `prefix_bck_${keyId}_${secret}`,
      '',
    ]) {
      expect(parseApiKeyToken(token)).toBeNull();
    }
  });
});

function apiKeyDeps(directory: {
  find: (keyId: string) => Promise<unknown>;
}): ApiDeps {
  return {
    apiKeyDirectory: directory as ApiDeps['apiKeyDirectory'],
    uow: {
      async withTenant(_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) {
        return fn({ tenantId: TENANT });
      },
    },
  } as unknown as ApiDeps;
}

describe('verifyApiKeyToken', () => {
  const keyId = '0123456789abcdef';
  const secret = 'A'.repeat(43);
  const token = `bck_${keyId}_${secret}`;

  function directoryRow(overrides: Record<string, unknown> = {}) {
    return {
      tenant_id: TENANT,
      principal_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      secret_sha256: '',
      scope: 'read' as const,
      revoked_at: null,
      ...overrides,
    };
  }

  it('rejects malformed tokens without a directory lookup', async () => {
    let lookups = 0;
    const deps = apiKeyDeps({
      async find() {
        lookups += 1;
        return null;
      },
    });
    const state = {
      limiter: createFixedWindowLimiter({ limit: 10, windowMs: 60_000 }),
      touch: { due: () => false },
    };
    await expect(
      verifyApiKeyToken(deps, state, 'bck_not-a-key', undefined, 'req-1'),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(lookups).toBe(0);
  });

  it('returns a tenant context with keyScope for a valid key', async () => {
    const { createHash } = await import('node:crypto');
    const row = directoryRow({
      secret_sha256: createHash('sha256').update(secret, 'utf8').digest('hex'),
      scope: 'write',
    });
    const deps = apiKeyDeps({ find: async () => row });
    const state = {
      limiter: createFixedWindowLimiter({ limit: 10, windowMs: 60_000 }),
      touch: { due: () => false },
    };
    const ctx = await verifyApiKeyToken(deps, state, token, undefined, 'req-2');
    expect(ctx.tenantId).toBe(TENANT);
    expect(ctx.keyScope).toBe('write');
  });

  it('rejects a revoked key and a wrong secret', async () => {
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(secret, 'utf8').digest('hex');
    const state = () => ({
      limiter: createFixedWindowLimiter({ limit: 10, windowMs: 60_000 }),
      touch: { due: () => false },
    });
    const revoked = apiKeyDeps({
      find: async () => directoryRow({ secret_sha256: hash, revoked_at: '2026-01-01T00:00:00.000Z' }),
    });
    await expect(verifyApiKeyToken(revoked, state(), token, undefined, 'req-3')).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    const wrongSecret = apiKeyDeps({
      find: async () => directoryRow({ secret_sha256: 'f'.repeat(64) }),
    });
    await expect(
      verifyApiKeyToken(wrongSecret, state(), token, undefined, 'req-4'),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('rejects a workspace header from another tenant', async () => {
    const { createHash } = await import('node:crypto');
    const row = directoryRow({
      secret_sha256: createHash('sha256').update(secret, 'utf8').digest('hex'),
    });
    const deps = apiKeyDeps({ find: async () => row });
    const state = {
      limiter: createFixedWindowLimiter({ limit: 10, windowMs: 60_000 }),
      touch: { due: () => false },
    };
    await expect(
      verifyApiKeyToken(
        deps,
        state,
        token,
        '99999999-9999-4999-8999-999999999999',
        'req-5',
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rate limits after the per-key budget', async () => {
    const { createHash } = await import('node:crypto');
    const row = directoryRow({
      secret_sha256: createHash('sha256').update(secret, 'utf8').digest('hex'),
    });
    const deps = apiKeyDeps({ find: async () => row });
    const state = {
      limiter: createFixedWindowLimiter({ limit: API_KEY_RATE_LIMIT, windowMs: 60_000 }),
      touch: { due: () => false },
    };
    for (let index = 0; index < API_KEY_RATE_LIMIT; index += 1) {
      await verifyApiKeyToken(deps, state, token, undefined, `req-${index}`);
    }
    await expect(
      verifyApiKeyToken(deps, state, token, undefined, 'req-over'),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
});

describe('createFixedWindowLimiter', () => {
  it('allows up to the limit then blocks until the window resets', () => {
    let now = 1_000;
    const limiter = createFixedWindowLimiter({ limit: 3, windowMs: 100, now: () => now });
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('k')).toBe(false);
    now += 100;
    expect(limiter.allow('k')).toBe(true);
    expect(limiter.allow('other')).toBe(true);
  });
});
