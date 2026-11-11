import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readZip } from '../../apps/api/src/exports/zip.ts';
import { WORKSPACE_HEADER } from '../../apps/api/src/tenancy.ts';
import { verifyWebhookSignature } from '../../packages/domain/src/secrets.ts';
import { proposeMapping } from '../../packages/migration-core/src/index.ts';
import { createWebhookDispatcher } from '../../workers/import-worker/src/index.ts';

import { loadFixture } from './harness/fixtures.ts';
import {
  createImportHarness,
  fixtureFile,
  finishImport,
  importToComplete,
  objectsOfType,
  profileOf,
  publishedTargetTypes,
  startImport,
  type ImportHarness,
  type ImportSession,
} from './harness/imports.ts';
import { companyFields, contactCompanyRelationship, field, ir } from './imports/irs.ts';

// M10 end to end: record history, lineage, graph, custom fields, API keys,
// webhooks and the workspace model key against the real API and Postgres.
// Workspace A holds the f01 contacts used by history, lineage, custom fields,
// API keys, webhooks and BYOK. Workspace B holds the f02 import used by the
// graph test and proves cross-tenant reads return 404.

const SECRET_KEY = randomBytes(32).toString('base64');
const MODEL_API_KEY = `sk-qa10-${'a'.repeat(30)}wxyz`;

let h: ImportHarness;
let a: ImportSession;
let b: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({
    slugs: ['m10-a', 'm10-b'],
    secretKey: SECRET_KEY,
    webhookAllowInsecure: true,
  });
  a = h.session('m10-a');
  b = h.session('m10-b');
});

afterAll(async () => {
  await h.close();
});

// ---------------------------------------------------------------- helpers

function dataOf<T>(res: { json(): unknown }): T {
  return (res.json() as { data: T }).data;
}

function patchObject(
  s: ImportSession,
  id: string,
  expectedVersion: number,
  patch: Record<string, unknown>,
) {
  return h.call(s, 'PATCH', `/v1/objects/${id}`, {
    body: { expected_version: expectedVersion, patch },
    idemKey: `k-${randomUUID()}`,
  });
}

// API key calls: the bck_ token replaces the session token and the workspace
// header is optional, matching contract m10 section 5.
function callKey(
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  options: { workspaceId?: string; body?: unknown; idemKey?: string } = {},
) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (options.workspaceId !== undefined) headers[WORKSPACE_HEADER] = options.workspaceId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.idemKey !== undefined) headers['idempotency-key'] = options.idemKey;
  return h.app.inject({
    method,
    url: path,
    headers,
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
}

async function contactTypeId(s: ImportSession): Promise<string> {
  const res = await h.call(s, 'GET', '/v1/object-types?status=published');
  expect(res.statusCode).toBe(200);
  const types = dataOf<Array<{ id: string; key: string; version: number }>>(res);
  const contact = types
    .filter((type) => type.key === 'contact')
    .sort((left, right) => right.version - left.version)[0];
  if (contact === undefined) throw new Error('published contact type missing');
  return contact.id;
}

async function importF01Contacts(s: ImportSession) {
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

interface HistoryFieldChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

interface HistoryEntry {
  readonly version: number;
  readonly change: string;
  readonly actor_id: string | null;
  readonly created_at: string;
  readonly changes: readonly HistoryFieldChange[];
}

interface HistoryData {
  readonly object_id: string;
  readonly entries: readonly HistoryEntry[];
  readonly complete: boolean;
}

interface LineageField {
  readonly field: string;
  readonly source_column: string | null;
  readonly source_value: unknown;
  readonly imported_value: unknown;
  readonly current_value: unknown;
  readonly changed_since_import: boolean;
  readonly last_changed_at: string | null;
  readonly last_changed_by: string | null;
}

interface LineageData {
  readonly object_id: string;
  readonly source: {
    readonly import_id: string;
    readonly filename: string;
    readonly artifact_sha256: string;
    readonly table_key: string;
    readonly row_number: number;
    readonly mapping_revision: number;
    readonly imported_at: string;
  } | null;
  readonly fields: readonly LineageField[];
}

interface GraphData {
  readonly root_id: string;
  readonly nodes: ReadonlyArray<{ id: string; type: string; label: string; depth: number }>;
  readonly edges: ReadonlyArray<{ id: string; relation_type: string; source_id: string; target_id: string }>;
  readonly truncated: boolean;
}

// ---------------------------------------------------------------- history

describe('m10 record history', () => {
  it('lists created, two updates, archive and restore with exact field diffs', async () => {
    const run = await importF01Contacts(a);
    expect(run.status.state).toBe('COMPLETE');

    const contacts = await objectsOfType(h, a, 'contact');
    const target = contacts.find((contact) => contact.data.email === 'alice@acme.example');
    expect(target).toBeDefined();
    const originalName = target?.data.name as string;

    const first = await patchObject(a, target!.id, target!.version, { name: `${originalName} One` });
    expect(first.statusCode).toBe(200);
    const v2 = dataOf<{ version: number }>(first).version;
    const second = await patchObject(a, target!.id, v2, { name: `${originalName} Two` });
    expect(second.statusCode).toBe(200);
    const v3 = dataOf<{ version: number }>(second).version;
    const archived = await h.call(a, 'DELETE', `/v1/objects/${target!.id}`, {
      body: { expected_version: v3 },
      idemKey: `k-${randomUUID()}`,
    });
    expect(archived.statusCode).toBe(200);
    const restored = await h.call(a, 'POST', `/v1/objects/${target!.id}/restore`, {
      idemKey: `k-${randomUUID()}`,
    });
    expect(restored.statusCode).toBe(200);

    const res = await h.call(a, 'GET', `/v1/objects/${target!.id}/history?limit=50`);
    expect(res.statusCode).toBe(200);
    const history = dataOf<HistoryData>(res);
    expect(history.object_id).toBe(target!.id);
    expect(history.complete).toBe(true);
    expect(history.entries.map((entry) => entry.change)).toEqual([
      'restored',
      'archived',
      'updated',
      'updated',
      'created',
    ]);

    const [restoredEntry, archivedEntry, updateTwo, updateOne, createdEntry] = history.entries;
    expect(restoredEntry?.changes).toEqual([]);
    expect(archivedEntry?.changes).toEqual([]);

    const nameChangeTwo = updateTwo?.changes.find((change) => change.field === 'name');
    expect(nameChangeTwo).toEqual({
      field: 'name',
      before: `${originalName} One`,
      after: `${originalName} Two`,
    });
    const nameChangeOne = updateOne?.changes.find((change) => change.field === 'name');
    expect(nameChangeOne).toEqual({
      field: 'name',
      before: originalName,
      after: `${originalName} One`,
    });

    // The oldest stored entry lists every field with before null.
    const createdName = createdEntry?.changes.find((change) => change.field === 'name');
    expect(createdName).toEqual({ field: 'name', before: null, after: originalName });
    expect(createdEntry?.changes.every((change) => change.before === null)).toBe(true);

    // Workspace B cannot read the history of a workspace A object.
    for (const path of ['history', 'lineage', 'graph']) {
      const denied = await h.call(b, 'GET', `/v1/objects/${target!.id}/${path}`);
      expect(denied.statusCode, `workspace B ${path}`).toBe(404);
    }
  });
});

// ---------------------------------------------------------------- lineage

describe('m10 import lineage', () => {
  it('traces an imported field to its source column and value', async () => {
    // The history test imported f01_contacts.csv into workspace A.
    const contacts = await objectsOfType(h, a, 'contact');
    const bob = contacts.find((contact) => contact.data.email === 'bob@acme.example');
    expect(bob).toBeDefined();

    const patched = await patchObject(a, bob!.id, bob!.version, { name: 'Bob Renamed' });
    expect(patched.statusCode).toBe(200);

    const res = await h.call(a, 'GET', `/v1/objects/${bob!.id}/lineage`);
    expect(res.statusCode).toBe(200);
    const lineage = dataOf<LineageData>(res);
    expect(lineage.object_id).toBe(bob!.id);
    expect(lineage.source).not.toBeNull();
    expect(lineage.source?.filename).toBe('f01_contacts.csv');
    expect(lineage.source?.table_key).toBe('f01_contacts');
    expect(lineage.source?.row_number).toBe(2);
    expect(lineage.source?.mapping_revision).toBe(1);

    const byField = new Map(lineage.fields.map((entry) => [entry.field, entry]));
    const name = byField.get('name');
    expect(name).toMatchObject({
      source_column: 'Full Name',
      source_value: 'Bob Jones',
      imported_value: 'Bob Jones',
      current_value: 'Bob Renamed',
      changed_since_import: true,
      last_changed_by: a.tenant.principalId,
    });
    expect(name?.last_changed_at).not.toBeNull();

    const email = byField.get('email');
    expect(email).toMatchObject({
      source_column: 'Email',
      source_value: 'bob@acme.example',
      imported_value: 'bob@acme.example',
      current_value: 'bob@acme.example',
      changed_since_import: false,
    });

    // A hand made record has no import source.
    const typeId = await contactTypeId(a);
    const created = await h.call(a, 'POST', '/v1/objects', {
      body: {
        type_id: typeId,
        data: { name: 'Hand Made', email: 'handmade@example.com' },
      },
      idemKey: `k-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(200);
    const handmadeId = dataOf<{ id: string }>(created).id;
    const handmadeRes = await h.call(a, 'GET', `/v1/objects/${handmadeId}/lineage`);
    expect(handmadeRes.statusCode).toBe(200);
    const handmade = dataOf<LineageData>(handmadeRes);
    expect(handmade.source).toBeNull();
    expect(handmade.fields.length).toBeGreaterThan(0);
    for (const entry of handmade.fields) {
      expect(entry.source_column).toBeNull();
      expect(entry.source_value).toBeNull();
      expect(entry.changed_since_import).toBe(false);
    }

    // Workspace B gets 404 on workspace A lineage.
    const denied = await h.call(b, 'GET', `/v1/objects/${bob!.id}/lineage`);
    expect(denied.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------- hubspot preset

describe('m10 hubspot import preset', () => {
  it('detects a HubSpot contacts export and imports it with the preset mapping', async () => {
    const fixture = await loadFixture('f14');
    const created = await startImport(h, a, fixtureFile(fixture, 'f14_hubspot_contacts.csv'));

    const profile = await profileOf(h, a, created.importId);
    const table = profile.tables.find((entry) => entry.key === 'f14_hubspot_contacts');
    expect(table?.detected_source).toMatchObject({
      system: 'hubspot',
      object: 'contacts',
      confidence: 1,
    });

    // The suggested mapping comes from the deterministic proposer, the same
    // function the web app uses to prefill the mapping step.
    const proposed = proposeMapping({
      artifactId: created.artifactId,
      profile,
      targetTypes: await publishedTargetTypes(h, a.tenant.tenantId),
      relationTypeKeys: ['contact_company'],
    });
    expect(proposed).not.toBeNull();
    expect(proposed?.target_type).toBe('contact');
    expect(proposed?.key).toEqual(['external_id']);
    const nameField = proposed?.fields.find((entry) => entry.target === 'name');
    expect(nameField).toMatchObject({
      source: 'First Name',
      transform: 'concat',
    });
    expect(nameField?.transform === 'concat' ? nameField.args?.sources : null).toEqual([
      'First Name',
      'Last Name',
    ]);
    expect(proposed?.fields.find((entry) => entry.target === 'email')).toMatchObject({
      source: 'Email',
      transform: 'trim_lower',
    });

    const result = await finishImport(h, a, created, proposed!);
    expect(result.status.state).toBe('COMPLETE');
    expect(result.reconciliation.imported).toBe(9);

    const contacts = await objectsOfType(h, a, 'contact');
    const first = contacts.find((contact) => contact.data.external_id === '1001');
    expect(first?.data.name).toBe('Avery Sample');
    expect(first?.data.email).toBe('avery@example.com');
    // Mixed case source emails are lowercased by the preset transform.
    const indy = contacts.find((contact) => contact.data.external_id === '1009');
    expect(indy?.data.email).toBe('indy@example.org');
    // A blank email still imports because the key is external_id.
    const blank = contacts.find((contact) => contact.data.external_id === '1004');
    expect(blank?.data.name).toBe('Dana Fakeworth');
  });
});

// ---------------------------------------------------------------- graph

describe('m10 object graph', () => {
  it('walks contact_company relations with type keys and reaches siblings at depth 2', async () => {
    const fixture = await loadFixture('f02');
    await importToComplete(h, b, fixtureFile(fixture, 'f02_companies.csv'), (artifactId) =>
      ir({
        artifactId,
        table: 'f02_companies',
        targetType: 'company',
        key: ['external_id'],
        fields: companyFields(),
      }),
    );
    const contactsRun = await importToComplete(h, b, fixtureFile(fixture, 'f02_contacts.csv'), (artifactId) =>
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
    expect(contactsRun.reconciliation.relations_created).toBe(3);

    const companies = await objectsOfType(h, b, 'company');
    const acme = companies.find((company) => company.data.name === 'Acme Growth');
    expect(acme).toBeDefined();

    const companyGraphRes = await h.call(b, 'GET', `/v1/objects/${acme!.id}/graph?depth=1`);
    expect(companyGraphRes.statusCode).toBe(200);
    const companyGraph = dataOf<GraphData>(companyGraphRes);
    expect(companyGraph.truncated).toBe(false);
    const nodeById = new Map(companyGraph.nodes.map((node) => [node.id, node]));
    expect(nodeById.get(acme!.id)).toMatchObject({ type: 'company', label: 'Acme Growth', depth: 0 });
    const contactNodes = companyGraph.nodes.filter((node) => node.type === 'contact');
    expect(contactNodes.map((node) => node.label).sort()).toEqual(['Alice Chen', 'Bob Jones']);
    for (const node of contactNodes) expect(node.depth).toBe(1);
    expect(companyGraph.edges).toHaveLength(2);
    for (const edge of companyGraph.edges) {
      expect(edge.relation_type).toBe('contact_company');
      expect(edge.source_id).not.toBe(acme!.id);
      expect(edge.target_id).toBe(acme!.id);
    }

    // Depth 2 from a contact reaches the sibling contact through the company.
    const contacts = await objectsOfType(h, b, 'contact');
    const alice = contacts.find((contact) => contact.data.email === 'alice@acme.example');
    expect(alice).toBeDefined();
    const deepRes = await h.call(b, 'GET', `/v1/objects/${alice!.id}/graph?depth=2`);
    expect(deepRes.statusCode).toBe(200);
    const deep = dataOf<GraphData>(deepRes);
    const deepById = new Map(deep.nodes.map((node) => [node.id, node]));
    const bob = contacts.find((contact) => contact.data.email === 'bob@acme.example');
    expect(deepById.get(bob!.id)).toMatchObject({ label: 'Bob Jones', depth: 2 });
    expect(deepById.get(acme!.id)?.depth).toBe(1);

    // Workspace A gets 404 on the workspace B graph.
    const denied = await h.call(a, 'GET', `/v1/objects/${acme!.id}/graph?depth=1`);
    expect(denied.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------- custom fields

describe('m10 custom fields', () => {
  it('adds a select field, validates values, and exports it', async () => {
    const added = await h.call(a, 'POST', '/v1/custom-fields', {
      body: { type: 'contact', key: 'tier', label: 'Tier', kind: 'select', options: ['gold', 'silver'] },
      idemKey: `k-${randomUUID()}`,
    });
    expect(added.statusCode).toBe(201);
    expect(dataOf<{ field: { property: string; kind: string } }>(added).field).toMatchObject({
      property: 'cf_tier',
      kind: 'select',
    });

    const contacts = await objectsOfType(h, a, 'contact');
    const target = contacts[0]!;
    const valid = await patchObject(a, target.id, target.version, { cf_tier: 'gold' });
    expect(valid.statusCode).toBe(200);
    const nextVersion = dataOf<{ version: number }>(valid).version;
    const invalid = await patchObject(a, target.id, nextVersion, { cf_tier: 'bronze' });
    expect(invalid.statusCode).toBe(400);

    const listed = await h.call(a, 'GET', '/v1/custom-fields?type=contact');
    expect(listed.statusCode).toBe(200);
    const fields = dataOf<Array<{ property: string }>>(listed);
    expect(fields.some((field) => field.property === 'cf_tier')).toBe(true);

    // Export jsonl carries the value and schema.json the new property.
    const exportRes = await h.call(a, 'POST', '/v1/exports', {
      body: { format: 'jsonl', include_schema: true, include_relations: false },
      idemKey: `k-${randomUUID()}`,
    });
    expect(exportRes.statusCode).toBe(200);
    const exportId = dataOf<{ id: string }>(exportRes).id;

    let job: { state: string } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const poll = await h.call(a, 'GET', `/v1/exports/${exportId}`);
      expect(poll.statusCode).toBe(200);
      job = dataOf<{ state: string }>(poll);
      if (job.state === 'READY' || job.state === 'FAILED') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(job?.state).toBe('READY');

    const chunks: Uint8Array[] = [];
    for await (const chunk of h.store.read(`tenant/${a.tenant.tenantId}/exports/${exportId}/export.zip`)) {
      chunks.push(chunk);
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const zip = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      zip.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const entries = new Map(readZip(zip).map((entry) => [entry.name, entry.bytes]));

    const objectsJsonl = new TextDecoder().decode(entries.get('objects.jsonl'));
    expect(objectsJsonl).toContain('"cf_tier":"gold"');

    const schemaEntry = entries.get('schema.json');
    expect(schemaEntry).toBeDefined();
    const schema = JSON.parse(new TextDecoder().decode(schemaEntry)) as {
      object_types: Array<{
        key: string;
        version: number;
        schema_json: { properties?: Record<string, unknown> };
      }>;
    };
    const contactType = schema.object_types
      .filter((type) => type.key === 'contact')
      .sort((left, right) => right.version - left.version)[0];
    expect(contactType?.schema_json.properties?.cf_tier).toMatchObject({
      type: 'string',
      enum: ['gold', 'silver'],
      'x-bc-custom': true,
    });

    // Workspace B's contact type never gained the field.
    const deniedFields = await h.call(b, 'GET', '/v1/custom-fields?type=contact');
    expect(deniedFields.statusCode).toBe(200);
    expect(dataOf<unknown[]>(deniedFields)).toEqual([]);
    const bTypes = await h.call(b, 'GET', '/v1/object-types?status=published');
    const bContact = dataOf<Array<{ key: string; schema_json: unknown }>>(bTypes).find(
      (type) => type.key === 'contact',
    );
    expect(JSON.stringify(bContact?.schema_json)).not.toContain('cf_tier');
  });
});

// ---------------------------------------------------------------- api keys

describe('m10 api keys', () => {
  it('scopes read and write keys, hides the secret, and revokes cleanly', async () => {
    const readRes = await h.call(a, 'POST', '/v1/api-keys', {
      body: { name: 'Reader', scope: 'read' },
    });
    expect(readRes.statusCode).toBe(201);
    const readKey = dataOf<{ id: string; secret: string; prefix: string; scope: string }>(readRes);
    expect(readKey.secret).toMatch(/^bck_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(readKey.scope).toBe('read');

    const writeRes = await h.call(a, 'POST', '/v1/api-keys', {
      body: { name: 'Writer', scope: 'write' },
    });
    expect(writeRes.statusCode).toBe(201);
    const writeKey = dataOf<{ id: string; secret: string; scope: string }>(writeRes);
    expect(writeKey.scope).toBe('write');

    // The secret is returned once at creation and never listed again.
    const list = await h.call(a, 'GET', '/v1/api-keys');
    expect(list.statusCode).toBe(200);
    const listed = dataOf<Array<Record<string, unknown>>>(list);
    expect(listed).toHaveLength(2);
    for (const entry of listed) expect(entry).not.toHaveProperty('secret');
    const listBody = JSON.stringify(listed);
    expect(listBody).not.toContain(readKey.secret);
    expect(listBody).not.toContain(writeKey.secret);

    // A target object for write-scope PATCH checks.
    const typeId = await contactTypeId(a);
    const created = await h.call(a, 'POST', '/v1/objects', {
      body: { type_id: typeId, data: { name: 'Key Target', email: 'keytarget@example.com' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(200);
    const target = dataOf<{ id: string; version: number }>(created);

    // Read key: lists objects without X-Workspace-ID, writes are refused.
    const readList = await callKey(readKey.secret, 'GET', '/v1/objects');
    expect(readList.statusCode).toBe(200);
    const wrongWorkspace = await callKey(readKey.secret, 'GET', '/v1/objects', {
      workspaceId: b.tenant.tenantId,
    });
    expect(wrongWorkspace.statusCode).toBe(403);
    const readPatch = await callKey(readKey.secret, 'PATCH', `/v1/objects/${target.id}`, {
      body: { expected_version: target.version, patch: { name: 'Nope' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(readPatch.statusCode).toBe(403);
    for (const adminPath of ['/v1/api-keys', '/v1/webhooks']) {
      const denied = await callKey(readKey.secret, 'GET', adminPath);
      expect(denied.statusCode, `read key ${adminPath}`).toBe(403);
    }

    // Write key: PATCH works, workspace admin routes stay refused.
    const writePatch = await callKey(writeKey.secret, 'PATCH', `/v1/objects/${target.id}`, {
      body: { expected_version: target.version, patch: { name: 'Key Patched' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(writePatch.statusCode).toBe(200);
    for (const adminPath of ['/v1/api-keys', '/v1/webhooks']) {
      const denied = await callKey(writeKey.secret, 'GET', adminPath);
      expect(denied.statusCode, `write key ${adminPath}`).toBe(403);
    }

    // Revoking kills the key everywhere.
    const revoked = await h.call(a, 'DELETE', `/v1/api-keys/${writeKey.id}`);
    expect(revoked.statusCode).toBe(200);
    const afterRevoke = await callKey(writeKey.secret, 'GET', '/v1/objects');
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.json().error.code).toBe('UNAUTHENTICATED');

    // The audit log never carries the secret either.
    const audit = await h.call(a, 'GET', '/v1/audit?limit=100');
    expect(audit.statusCode).toBe(200);
    const auditBody = JSON.stringify(audit.json());
    expect(auditBody).not.toContain(readKey.secret);
    expect(auditBody).not.toContain(writeKey.secret);
    expect(auditBody).not.toContain(readKey.secret.split('_')[2]);
  });
});

// ---------------------------------------------------------------- webhooks

interface CapturedRequest {
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

let receiver: Server | null = null;
let receiverPort = 0;
let receiverStatus = 200;
const receivedRequests: CapturedRequest[] = [];

describe('m10 webhooks', () => {
  beforeAll(async () => {
    receiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        receivedRequests.push({
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = receiverStatus;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => receiver!.listen(0, '127.0.0.1', resolve));
    receiverPort = (receiver.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (receiver !== null) {
      await new Promise<void>((resolve) => receiver!.close(() => resolve()));
    }
  });

  it('delivers a signed ids-only payload and retries a failing endpoint', async () => {
    const created = await h.call(a, 'POST', '/v1/webhooks', {
      body: { url: 'http://hooks.example.com/hook', event_types: ['object.updated'] },
    });
    expect(created.statusCode).toBe(201);
    const endpoint = dataOf<{ id: string; signing_secret: string }>(created);
    expect(endpoint.signing_secret).toMatch(/^whsec_/);

    // Any record update fans out one object.updated delivery.
    const contacts = await objectsOfType(h, a, 'contact');
    const target = contacts[0]!;
    const patched = await patchObject(a, target.id, target.version, { name: 'Webhook Patch Name' });
    expect(patched.statusCode).toBe(200);
    const patchedId = dataOf<{ id: string }>(patched).id;

    // The dispatcher resolves webhook URLs through the real store; the fetch
    // below forwards to the local receiver so the test never leaves the host.
    const forwardToReceiver: typeof fetch = async (_input, init) =>
      fetch(`http://127.0.0.1:${receiverPort}/hook`, init);
    const dispatcher = createWebhookDispatcher({
      store: h.handle.webhookDispatch,
      uow: h.handle.uow,
      secretKey: SECRET_KEY,
      allowInsecure: true,
      fetch: forwardToReceiver,
    });

    const before = receivedRequests.length;
    expect(await dispatcher.runOnce()).toBeGreaterThanOrEqual(1);
    expect(receivedRequests.length).toBe(before + 1);
    const request = receivedRequests[receivedRequests.length - 1]!;

    const signature = request.headers['bc-webhook-signature'];
    const timestamp = Number(request.headers['bc-webhook-timestamp']);
    expect(typeof signature).toBe('string');
    expect(
      verifyWebhookSignature(
        endpoint.signing_secret,
        timestamp,
        request.body,
        signature as string,
        Math.floor(Date.now() / 1000),
      ),
    ).toBe(true);

    const payload = JSON.parse(request.body) as {
      id: string;
      type: string;
      workspace_id: string;
      created_at: string;
      data: { event_id: string; occurred_at: string; data: Record<string, unknown> };
    };
    expect(payload.type).toBe('object.updated');
    expect(payload.workspace_id).toBe(a.tenant.tenantId);
    expect(payload.data.data.object_id).toBe(patchedId);
    // Ids and versions only: record field values never leave in a webhook.
    expect(request.body).not.toContain('Webhook Patch Name');
    expect(request.body).not.toContain(target.data.name as string);

    const deliveriesRes = await h.call(a, 'GET', `/v1/webhooks/${endpoint.id}/deliveries?limit=10`);
    expect(deliveriesRes.statusCode).toBe(200);
    const deliveries = dataOf<
      Array<{ id: string; status: string; attempts: number; delivered_at: string | null }>
    >(deliveriesRes);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(deliveries[0]?.delivered_at).not.toBeNull();

    // A 500 answer leaves the next delivery pending with one attempt recorded.
    receiverStatus = 500;
    const second = await patchObject(a, patchedId, dataOf<{ version: number }>(patched).version, {
      name: 'Webhook Patch Two',
    });
    expect(second.statusCode).toBe(200);
    await dispatcher.runOnce();

    const afterRes = await h.call(a, 'GET', `/v1/webhooks/${endpoint.id}/deliveries?limit=10`);
    const after = dataOf<
      Array<{ id: string; status: string; attempts: number; last_error: string | null; last_http_status: number | null }>
    >(afterRes);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'http_500',
      last_http_status: 500,
    });
    expect(after[1]?.status).toBe('delivered');
    receiverStatus = 200;
  });
});

// ---------------------------------------------------------------- model key

describe('m10 workspace model key', () => {
  it('stores a sealed BYOK key and shows only source and last4', async () => {
    const initial = await h.call(a, 'GET', '/v1/workspace/model-key');
    expect(initial.statusCode).toBe(200);
    expect(dataOf<{ source: string }>(initial).source).toBe('none');

    // M11a: a workspace model key requires the terms checkbox (contract v13).
    const put = await h.call(a, 'PUT', '/v1/workspace/model-key', {
      body: {
        provider: 'openai',
        api_key: MODEL_API_KEY,
        model: 'gpt-4.1-mini',
        accept_terms: true,
      },
    });
    expect(put.statusCode).toBe(200);
    const status = dataOf<{
      source: string;
      provider: string;
      model: string;
      last4: string;
      updated_at: string;
      terms_accepted_at: string | null;
    }>(put);
    expect(status).toMatchObject({
      source: 'workspace',
      provider: 'openai',
      model: 'gpt-4.1-mini',
      last4: 'wxyz',
    });
    expect(status.terms_accepted_at).not.toBeNull();
    expect(JSON.stringify(status)).not.toContain(MODEL_API_KEY);

    const got = await h.call(a, 'GET', '/v1/workspace/model-key');
    expect(dataOf<{ source: string; last4: string }>(got)).toMatchObject({
      source: 'workspace',
      last4: 'wxyz',
    });
    expect(got.body).not.toContain(MODEL_API_KEY);

    // The database holds only the sealed value; the raw key is nowhere.
    const { rows } = await h.db.admin.query<{ model_key_sealed: string; model_key_last4: string }>(
      'SELECT model_key_sealed, model_key_last4 FROM public.workspace_settings WHERE tenant_id = $1',
      [a.tenant.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.model_key_sealed).toMatch(/^v1\./);
    expect(rows[0]?.model_key_sealed).not.toContain(MODEL_API_KEY);
    expect(rows[0]?.model_key_last4).toBe('wxyz');

    const cleared = await h.call(a, 'DELETE', '/v1/workspace/model-key');
    expect(cleared.statusCode).toBe(200);
    const after = await h.call(a, 'GET', '/v1/workspace/model-key');
    expect(['none', 'server']).toContain(dataOf<{ source: string }>(after).source);
  });
});
