// End-to-end import harness for the F01-F13 fixture tests.
//
// Wires the real pieces together against a cloned qa_it_* database:
// buildApp from apps/api with a createDb handle on the bc_runtime role,
// createMemoryArtifactStore for uploads, a static token verifier and tenant
// resolver for seeded tenants, the real validateMappingIr from
// @bc/migration-core and the real createWorker from @bc/import-worker.
//
// Flow helpers mirror the API contract: create upload, complete-upload,
// worker profile, post mapping, validate, worker validate, approve, execute,
// worker execute, then reconciliation and row-level assertions.

import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { Pool, type Client } from 'pg';
import { expect } from 'vitest';

import { buildApp } from '../../../apps/api/src/app.ts';
import type { TokenVerifier, VerifiedIdentity } from '../../../apps/api/src/auth.ts';
import {
  createDirectoryTenantResolver,
  createStaticTenantResolver,
  WORKSPACE_HEADER,
} from '../../../apps/api/src/tenancy.ts';
import {
  createApiKeyDirectory,
  createDb,
  createInvitationAcceptor,
  createInvitationDirectory,
  createMemoryArtifactStore,
} from '../../../packages/db/src/index.ts';
import type { DbHandle } from '../../../packages/db/src/index.ts';
import { REPO_ROOT } from '../../../packages/db/src/env.ts';
import { identityKey } from '../../../packages/domain/src/index.ts';
import { parseSecretKey } from '../../../packages/domain/src/secrets.ts';
import { validateMappingIr } from '../../../packages/migration-core/src/index.ts';
import type { ImportLimits, ImportProfile } from '../../../packages/migration-core/src/index.ts';
import { createWorker } from '../../../workers/import-worker/src/index.ts';
import type { Worker, WorkerDeps } from '../../../workers/import-worker/src/index.ts';
import type {
  ArtifactStore,
  Capability,
  ImportTargetType,
  ImportTask,
  MappingIr,
  Uuid,
} from '../../../packages/contracts/src/index.ts';

import { roleConnectionString, withTestDb, type TestDb } from './database.ts';
import type { LoadedFixture } from './fixtures.ts';
import { seedTenant, type SeededTenant } from './seed.ts';

export const IMPORT_ISSUER = 'https://qa-imports.test';

const ALL_CAPABILITIES: readonly Capability[] = [
  'schema:write',
  'object:read',
  'object:create',
  'object:update',
  'object:archive',
  'relation:create',
  'import:create',
  'import:approve',
  'import:execute',
  'audit:read',
  'agent:plan',
  'agent:execute',
];

const IMPORT_MAX_BYTES = 50 * 1024 * 1024;
const WORKER_LIMITS: ImportLimits = {
  maxBytes: IMPORT_MAX_BYTES,
  maxDecompressedBytes: 250 * 1024 * 1024,
  maxRows: 100_000,
  maxNestingDepth: 8,
};
const DEFAULT_BATCH_SIZE = 2;

// ---------------------------------------------------------------- wire types

// The app type is derived from buildApp so this file never imports fastify
// directly; tests/ is not a workspace package and cannot resolve it.
type ApiApp = ReturnType<typeof buildApp>;
type Injected = Awaited<ReturnType<ApiApp['inject']>>;

export interface ImportStatusData {
  readonly id: string;
  readonly artifact_id: string;
  readonly state: string;
  readonly job_revision: number;
  readonly current_mapping_revision: number;
  readonly stage_progress: number;
  readonly counts: Record<string, number>;
  readonly errors?: readonly Record<string, unknown>[];
  readonly filename?: string;
  readonly warnings: readonly string[];
  readonly prior_import_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export type ProfileData = ImportProfile;

export interface MappingRevisionData {
  readonly id: string;
  readonly revision: number;
  readonly mapping_ir: Record<string, unknown>;
  readonly mapping_hash: string;
  readonly created_at: string;
}

export interface ValidationData {
  readonly id: string;
  readonly validation_hash: string;
  readonly status: string;
  readonly parsed: number;
  readonly valid: number;
  readonly quarantined: number;
  readonly skipped: number;
  readonly unresolved_relations: number;
  readonly warnings: readonly string[];
  readonly errors: readonly Record<string, unknown>[];
  readonly warning_counts?: Record<string, number>;
  readonly unmapped_columns?: readonly string[];
}

export interface ApprovalData {
  readonly id: string;
  readonly expires_at: string;
  readonly approval_token: string;
}

export interface ExecutionData {
  readonly job_id: string;
  readonly state: string;
  readonly job_revision: number;
}

export interface ReconciliationData {
  readonly import_id: string;
  readonly parsed: number;
  readonly imported: number;
  readonly quarantined: number;
  readonly explicitly_skipped: number;
  readonly relations_created: number;
  readonly unresolved_relations: number;
  readonly complete: boolean;
}

export interface RejectedRowData {
  readonly table_key: string;
  readonly row_number: number;
  readonly error_code: string;
  readonly remediation: string;
  readonly source_row_key: string;
}

export interface ObjectRecordData {
  readonly id: string;
  readonly type_id: string;
  readonly data: Record<string, unknown>;
  readonly version: number;
  readonly source_ref: Record<string, unknown> | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface StagingRowData {
  readonly id: string;
  readonly table_key: string;
  readonly row_number: number;
  readonly source_row_key: string;
  readonly payload: { source?: Record<string, unknown>; data?: Record<string, unknown> };
  readonly validation_status: string;
  readonly errors: readonly Record<string, unknown>[];
}

export interface RelationIntentData {
  readonly id: string;
  readonly staging_row_id: string;
  readonly relation_type_key: string;
  readonly target_type_key: string;
  readonly lookup_field: string;
  readonly lookup_value: string;
  readonly on_missing: string;
  readonly status: string;
  readonly relation_id: string | null;
  readonly error_code: string | null;
}

export interface LineageRowData {
  readonly id: string;
  readonly staging_row_id: string;
  readonly object_id: string;
  readonly mapping_revision_id: string;
  readonly field_sources: Record<string, string>;
}

export interface DriveResult {
  readonly importId: Uuid;
  readonly artifactId: Uuid;
  readonly status: ImportStatusData;
  readonly profile: ProfileData;
  readonly mapping: MappingRevisionData;
  readonly validation: ValidationData;
  readonly approval: ApprovalData;
  readonly execution: ExecutionData;
  readonly reconciliation: ReconciliationData;
  readonly rejectedRows: readonly RejectedRowData[];
}

// ---------------------------------------------------------------- http helpers

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface CallOptions {
  readonly body?: unknown;
  readonly idemKey?: string;
  readonly headers?: Record<string, string>;
}

export interface ImportSession {
  readonly slug: string;
  readonly tenant: SeededTenant;
  readonly token: string;
}

export interface ImportHarness {
  readonly db: TestDb;
  readonly handle: DbHandle;
  readonly store: ArtifactStore;
  readonly app: ApiApp;
  readonly worker: Worker;
  /**
   * The exact deps object passed to buildApp, including the M11d setup and
   * playbook repositories. M11d tests hand it to runSetupTick, which the API
   * lane exports from apps/api/src/setup/orchestrator.ts (contract v16).
   */
  readonly apiDeps: Parameters<typeof buildApp>[0];
  readonly sessions: ReadonlyMap<string, ImportSession>;
  session(slug: string): ImportSession;
  call(session: ImportSession, method: HttpMethod, path: string, options?: CallOptions): Promise<Injected>;
  /**
   * Registers another bearer token for the fake verifier. Used for invited
   * members and wrong-email identities in M11a tests. The subject is the raw
   * OIDC sub; the API hashes it with the issuer exactly like production. The
   * optional email claim mirrors the OIDC verifier (contract m11a section 3).
   */
  addIdentity(token: string, identity: { subject: string; email?: string }): void;
  /**
   * Builds another worker on the same db handle, artifact store, limits and
   * batch size as the harness worker. Used for crash-resume tests (F08) where
   * a "second worker" must pick up the queue after the first one dies.
   */
  spawnWorker(overrides?: {
    batchSize?: number;
    limits?: ImportLimits;
    hooks?: WorkerDeps['hooks'];
  }): Worker;
  close(): Promise<void>;
}

export interface ImportHarnessOptions {
  readonly slugs: readonly string[];
  readonly batchSize?: number;
  /** Declared-size ceiling enforced by POST /imports (API side). */
  readonly importMaxBytes?: number;
  /** Parser limits enforced by the worker. Defaults to WORKER_LIMITS. */
  readonly workerLimits?: ImportLimits;
  /** Crash seams forwarded to the harness worker only. */
  readonly workerHooks?: WorkerDeps['hooks'];
  /** Raw BC_SECRET_KEY value (32 bytes, base64). Enables model keys and webhooks. */
  readonly secretKey?: string;
  /** WEBHOOK_ALLOW_INSECURE=1 equivalent for the API and dispatcher. */
  readonly webhookAllowInsecure?: boolean;
  /** Seed the M5 CRM types in every tenant (M11b agent tests). */
  readonly crmTypes?: boolean;
  /**
   * Resolve tenants through auth_private.workspace_directory on the
   * bc_resolver pool instead of the static map. Required when memberships
   * change during a test (invitations, removal, workspace delete) because the
   * directory reflects the database on every request. Seeded principals then
   * store identityKey(issuer, subject) in principals.subject like production.
   */
  readonly directoryResolver?: boolean;
  /** Fastify log destination; enables logger output for leak assertions. */
  readonly logStream?: NodeJS.WritableStream;
  /** Retention policy reported by GET /v1/workspace/retention (contract v13). */
  readonly retentionPolicy?: {
    readonly upload_days: number;
    readonly audit_days: number;
    readonly purge_days: number;
  };
  /** Web origin used to build invitation accept URLs. */
  readonly webPublicUrl?: string;
  /**
   * M11c connector wiring forwarded to buildApp as ApiDeps fields (contract
   * v15). connectorProviders is the provider port api13 injects (built from
   * @bc/migration-core provider definitions pointed at the test mock);
   * connectorConfig carries the redirect URL. Both stay undefined until the
   * caller supplies them, which keeps authorize answering NOT_CONFIGURED.
   */
  readonly connectorProviders?: unknown;
  readonly connectorConfig?: unknown;
}

function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function expectStatus(res: Injected, status: number): void {
  if (res.statusCode !== status) {
    throw new Error(`expected HTTP ${status}, got ${res.statusCode}: ${res.body}`);
  }
}

function dataOf<T>(res: Injected): T {
  return (res.json() as { data: T }).data;
}

function errorCodeOf(res: Injected): string {
  return (res.json() as { error: { code: string } }).error.code;
}

// Drains every claimable queue item. Returns the number of tasks run.
// A task that fails fatally is completed by the worker itself; a transient
// failure reschedules with a delay and shows up as a stuck job later, which
// the fixture assertions then report.
export async function drainWorker(worker: Worker, maxRuns = 1000): Promise<number> {
  let ran = 0;
  while (await worker.runOnce()) {
    ran += 1;
    if (ran > maxRuns) throw new Error('drainWorker exceeded 1000 queue items');
  }
  return ran;
}

// ---------------------------------------------------------------- harness

export async function createImportHarness(options: ImportHarnessOptions): Promise<ImportHarness> {
  const db = await withTestDb();
  const handle = createDb({ databaseUrl: roleConnectionString(db.name, 'bc_runtime') });
  const store = createMemoryArtifactStore();
  // API key auth resolves keys through auth_private.api_key_directory, which
  // only the bc_resolver role may read (contract db-roles and m10 section 5).
  const resolverPool = new Pool({
    connectionString: roleConnectionString(db.name, 'bc_resolver'),
    max: 2,
  });
  const apiKeyDirectory = createApiKeyDirectory(resolverPool);

  const identities = new Map<string, VerifiedIdentity>();
  const useDirectoryResolver = options.directoryResolver === true;
  const resolver = useDirectoryResolver
    ? createDirectoryTenantResolver({
        databaseUrl: roleConnectionString(db.name, 'bc_resolver'),
      })
    : createStaticTenantResolver();
  const sessions = new Map<string, ImportSession>();
  for (const slug of options.slugs) {
    // Directory mode stores the OIDC identity key in principals.subject, the
    // same value production provisioning writes, so the workspace_directory
    // trigger and the directory resolver agree.
    const storedSubject = useDirectoryResolver
      ? identityKey(IMPORT_ISSUER, `owner-${slug}`)
      : undefined;
    const tenant = await seedTenant(
      slug,
      db,
      {
        ...(storedSubject === undefined ? {} : { subject: storedSubject }),
        ...(options.crmTypes === true ? { crmTypes: true } : {}),
      },
    );
    const token = `qat-${slug}`;
    const subject = useDirectoryResolver ? `owner-${slug}` : tenant.subject;
    identities.set(token, { issuer: IMPORT_ISSUER, subject });
    if (!useDirectoryResolver) {
      (resolver as ReturnType<typeof createStaticTenantResolver>).add({
        issuer: IMPORT_ISSUER,
        subject: tenant.subject,
        workspaceId: tenant.tenantId,
        tenantId: tenant.tenantId,
        principalId: tenant.principalId,
        capabilities: [...ALL_CAPABILITIES],
      });
    }
    sessions.set(slug, { slug, tenant, token });
  }

  const verifier: TokenVerifier = {
    async verify(token: string): Promise<VerifiedIdentity> {
      const identity = identities.get(token);
      if (identity === undefined) throw new Error('unknown test token');
      return identity;
    },
  };

  // M11a repositories and cross-tenant helpers (contract v13). Passed through
  // a spread so this file compiles before and after the API lane adds the
  // matching ApiDeps fields; the names mirror apps/api/src/routes.ts.
  const m11aDeps = {
    access: handle.access,
    workspaces: handle.workspaces,
    members: handle.members,
    invitations: handle.invitations,
    invitationDirectory: createInvitationDirectory(resolverPool),
    invitationAcceptor: createInvitationAcceptor(handle.runtimePool),
    lifecycle: handle.lifecycle,
    retention: handle.retention,
    aiSettings: handle.aiSettings,
    customFieldEditor: handle.customFieldEditor,
    retentionPolicy: options.retentionPolicy ?? {
      upload_days: 30,
      audit_days: 365,
      purge_days: 30,
    },
    webPublicUrl: options.webPublicUrl ?? 'https://app.qa11.test',
  };

  // M11b governed agents (contract v14). Same spread trick as m11aDeps: the
  // names mirror the DbHandle fields and the ApiDeps fields api12 adds.
  const m11bDeps = {
    agentPlans: handle.agentPlans,
    agentAuthority: handle.agentAuthority,
    agentActions: handle.agentActions,
    management: handle.management,
  };

  // M11c connectors and readiness (contract v15). The repositories always
  // come from the db handle like main.ts wires them; the provider port and
  // config are optional so a harness without connector options answers
  // NOT_CONFIGURED exactly like an unconfigured server.
  const m11cDeps = {
    connectors: handle.connectors,
    diagnostics: handle.diagnostics,
    ...(options.connectorProviders !== undefined
      ? { connectorProviders: options.connectorProviders }
      : {}),
    ...(options.connectorConfig !== undefined
      ? { connectorConfig: options.connectorConfig }
      : {}),
  };

  // M11d one-click setup and playbooks (contract v16). Same spread trick as
  // m11aDeps: the names mirror the DbHandle fields and the ApiDeps fields
  // api14 adds.
  const m11dDeps = {
    setup: handle.setup,
    setupQueue: handle.setupQueue,
    playbooks: handle.playbooks,
  };

  const apiDeps = {
    verifier,
    tenants: resolver,
    uow: handle.uow,
    objectTypes: handle.objectTypes,
    objects: handle.objects,
    relations: handle.relations,
    idempotency: handle.idempotency,
    authorizer: handle.authorizer,
    audit: handle.audit,
    imports: handle.imports,
    importQueue: handle.queue,
    artifacts: store,
    importMaxBytes: options.importMaxBytes ?? IMPORT_MAX_BYTES,
    mapping: { validateMappingIr },
    preferences: handle.preferences,
    recovery: handle.recovery,
    history: handle.history,
    customFields: handle.customFields,
    apiKeys: handle.apiKeys,
    apiKeyDirectory,
    webhooks: handle.webhooks,
    workspaceSettings: handle.workspaceSettings,
    relationTypes: handle.relationTypes,
    secretKey:
      options.secretKey === undefined ? null : parseSecretKey(options.secretKey),
    webhookAllowInsecure: options.webhookAllowInsecure === true,
    ...m11aDeps,
    ...m11bDeps,
    ...m11cDeps,
    ...m11dDeps,
    // The optional connector fields arrive as unknown so older harnesses
    // compile before api13 types them; the cast keeps ApiDeps honest about
    // what buildApp actually receives.
  } as Parameters<typeof buildApp>[0];

  const app = buildApp(
    apiDeps,
    options.logStream === undefined
      ? {}
      : { logger: true, logStream: options.logStream },
  );

  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const workerLimits = options.workerLimits ?? WORKER_LIMITS;
  const makeWorker = (overrides: {
    batchSize?: number;
    limits?: ImportLimits;
    hooks?: WorkerDeps['hooks'];
  } = {}): Worker =>
    createWorker({
      db: handle,
      store,
      limits: overrides.limits ?? workerLimits,
      batchSize: overrides.batchSize ?? batchSize,
      ...(overrides.hooks !== undefined ? { hooks: overrides.hooks } : {}),
    });
  const worker = makeWorker({ hooks: options.workerHooks });

  let closed = false;
  return {
    db,
    handle,
    store,
    app,
    worker,
    apiDeps,
    sessions,
    spawnWorker: makeWorker,
    session(slug: string): ImportSession {
      const session = sessions.get(slug);
      if (session === undefined) throw new Error(`no seeded session for slug ${slug}`);
      return session;
    },
    addIdentity(token: string, identity: { subject: string; email?: string }): void {
      identities.set(token, { issuer: IMPORT_ISSUER, ...identity });
    },
    async call(session, method, path, callOptions = {}) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${session.token}`,
        [WORKSPACE_HEADER]: session.tenant.tenantId,
        ...callOptions.headers,
      };
      if (callOptions.body !== undefined) headers['content-type'] = 'application/json';
      if (callOptions.idemKey !== undefined) headers['idempotency-key'] = callOptions.idemKey;
      return app.inject({
        method,
        url: path,
        headers,
        ...(callOptions.body !== undefined ? { payload: JSON.stringify(callOptions.body) } : {}),
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      await app.close();
      await handle.close();
      const closable = resolver as { close?: () => Promise<void> };
      await closable.close?.();
      await resolverPool.end();
    },
  };
}

// ---------------------------------------------------------------- flow steps

export interface UploadFile {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly sha256?: string;
}

export interface CreatedImport {
  readonly importId: Uuid;
  readonly artifactId: Uuid;
  readonly storageKey: string;
  readonly sha256: string;
}

async function artifactRow(
  h: ImportHarness,
  importId: Uuid,
): Promise<{ artifact_id: string; storage_key: string }> {
  const { rows } = await h.db.admin.query<{ artifact_id: string; storage_key: string }>(
    `SELECT a.id AS artifact_id, a.storage_key
     FROM public.import_jobs j
     JOIN public.source_artifacts a
       ON a.tenant_id = j.tenant_id AND a.id = j.artifact_id
     WHERE j.id = $1`,
    [importId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no artifact row for import ${importId}`);
  return row;
}

// POST /imports, put the bytes into the artifact store, POST complete-upload,
// then drain the worker so the profile task finishes (state MAPPING_PROPOSED).
export async function startImport(
  h: ImportHarness,
  s: ImportSession,
  file: UploadFile,
): Promise<CreatedImport> {
  const sha256 = file.sha256 ?? sha256Hex(file.bytes);
  const created = await h.call(s, 'POST', '/v1/imports', {
    body: { filename: file.filename, size_bytes: file.bytes.byteLength, sha256 },
    idemKey: `create-${randomUUID()}`,
  });
  expectStatus(created, 200);
  const createdBody = dataOf<{ import_id: string }>(created);
  const artifact = await artifactRow(h, createdBody.import_id);
  await h.store.put(artifact.storage_key, file.bytes);
  const done = await h.call(s, 'POST', `/v1/imports/${createdBody.import_id}/complete-upload`, {
    body: { sha256 },
    idemKey: `upload-${randomUUID()}`,
  });
  expectStatus(done, 200);
  await drainWorker(h.worker);
  return {
    importId: createdBody.import_id,
    artifactId: artifact.artifact_id,
    storageKey: artifact.storage_key,
    sha256,
  };
}

export async function statusOf(h: ImportHarness, s: ImportSession, importId: Uuid): Promise<ImportStatusData> {
  const res = await h.call(s, 'GET', `/v1/imports/${importId}`);
  expectStatus(res, 200);
  return dataOf<ImportStatusData>(res);
}

export async function profileOf(h: ImportHarness, s: ImportSession, importId: Uuid): Promise<ProfileData> {
  const res = await h.call(s, 'GET', `/v1/imports/${importId}/profile`);
  expectStatus(res, 200);
  return dataOf<ProfileData>(res);
}

export async function postMapping(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
  ir: MappingIr,
  idemKey = `map-${randomUUID()}`,
): Promise<MappingRevisionData> {
  const status = await statusOf(h, s, importId);
  const res = await h.call(s, 'POST', `/v1/imports/${importId}/mapping`, {
    body: { mapping_ir: ir as unknown as Record<string, unknown>, expected_revision: status.job_revision },
    idemKey,
  });
  expectStatus(res, 200);
  return dataOf<MappingRevisionData>(res);
}

export async function postValidate(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
  options: { acknowledgeWarnings?: readonly string[]; idemKey?: string } = {},
): Promise<ExecutionData> {
  const status = await statusOf(h, s, importId);
  const body: Record<string, unknown> = { expected_revision: status.job_revision };
  if (options.acknowledgeWarnings !== undefined) {
    body.acknowledge_warnings = [...options.acknowledgeWarnings];
  }
  const res = await h.call(s, 'POST', `/v1/imports/${importId}/validate`, {
    body,
    idemKey: options.idemKey ?? `val-${randomUUID()}`,
  });
  expectStatus(res, 200);
  return dataOf<ExecutionData>(res);
}

export async function validationOf(h: ImportHarness, s: ImportSession, importId: Uuid): Promise<ValidationData> {
  const res = await h.call(s, 'GET', `/v1/imports/${importId}/validation`);
  expectStatus(res, 200);
  return dataOf<ValidationData>(res);
}

export async function approveOf(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
  hashes: { mappingHash: string; validationHash: string },
  idemKey = `app-${randomUUID()}`,
): Promise<ApprovalData> {
  const res = await h.call(s, 'POST', `/v1/imports/${importId}/approve`, {
    body: { mapping_hash: hashes.mappingHash, validation_hash: hashes.validationHash },
    idemKey,
  });
  expectStatus(res, 200);
  return dataOf<ApprovalData>(res);
}

export async function executeOf(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
  approvalToken: string,
  idemKey = `exec-${randomUUID()}`,
): Promise<Injected> {
  return h.call(s, 'POST', `/v1/imports/${importId}/execute`, {
    body: { approval_token: approvalToken },
    idemKey,
  });
}

// ---------------------------------------------------------------- G1 records

// When G1_RECORD is set, every import that reaches a reconciliation read gets
// one JSON line in .tmp/g1/records.jsonl. scripts/g1-report.mjs turns those
// lines into the G1 evidence table. Recording is deduplicated per import id so
// repeated reconciliation reads never double-count a run.
const G1_RECORDS_DIR = path.join(REPO_ROOT, '.tmp', 'g1');
const G1_RECORDS_FILE = path.join(G1_RECORDS_DIR, 'records.jsonl');
const g1RecordedImportIds = new Set<string>();

function g1FixtureId(slug: string): string {
  const match = /^f(\d{1,2})/i.exec(slug);
  return match === null ? slug : `F${(match[1] as string).padStart(2, '0')}`;
}

async function recordG1Reconciliation(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
  counts: ReconciliationData,
): Promise<void> {
  if (process.env.G1_RECORD === undefined || process.env.G1_RECORD === '') return;
  if (g1RecordedImportIds.has(importId)) return;
  g1RecordedImportIds.add(importId);
  const info = await tenantQuery<{
    state: string;
    created_at: string;
    correlation_id: string | null;
    sha256: string;
  } | null>(h, s.tenant.tenantId, async (client) => {
    const { rows } = await client.query<{
      state: string;
      created_at: string;
      correlation_id: string | null;
      sha256: string;
    }>(
      `SELECT j.state, j.created_at,
              j.metadata ->> 'correlation_id' AS correlation_id,
              a.sha256
       FROM public.import_jobs j
       JOIN public.source_artifacts a
         ON a.tenant_id = j.tenant_id AND a.id = j.artifact_id
       WHERE j.id = $1`,
      [importId],
    );
    return rows[0] ?? null;
  });
  if (info === null) return;
  const elapsed = Date.now() - Date.parse(info.created_at);
  const record = {
    fixture: g1FixtureId(s.slug),
    import_id: importId,
    request_id: info.correlation_id,
    state: info.state,
    parsed: counts.parsed,
    imported: counts.imported,
    quarantined: counts.quarantined,
    explicitly_skipped: counts.explicitly_skipped,
    relations_created: counts.relations_created,
    unresolved_relations: counts.unresolved_relations,
    elapsed_ms: Number.isFinite(elapsed) ? elapsed : null,
    source_sha256: info.sha256,
    recorded_at: new Date().toISOString(),
  };
  await mkdir(G1_RECORDS_DIR, { recursive: true });
  await appendFile(G1_RECORDS_FILE, `${JSON.stringify(record)}\n`, 'utf8');
}

export async function reconciliationOf(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
): Promise<ReconciliationData> {
  const res = await h.call(s, 'GET', `/v1/imports/${importId}/reconciliation`);
  expectStatus(res, 200);
  const data = dataOf<ReconciliationData>(res);
  await recordG1Reconciliation(h, s, importId, data);
  return data;
}

export async function rejectedRowsOf(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
): Promise<RejectedRowData[]> {
  const res = await h.call(s, 'GET', `/v1/imports/${importId}/rejected-rows`);
  expectStatus(res, 200);
  return dataOf<RejectedRowData[]>(res);
}

export interface FinishOptions {
  readonly acknowledgeWarnings?: readonly string[];
}

// Mapping revision through execute and worker drain. Returns every artifact
// of the run for assertions. Expects the job to reach AWAITING_APPROVAL;
// callers that need the failed-validation path drive the steps themselves.
export async function finishImport(
  h: ImportHarness,
  s: ImportSession,
  created: CreatedImport,
  ir: MappingIr,
  options: FinishOptions = {},
): Promise<DriveResult> {
  const mapping = await postMapping(h, s, created.importId, ir);
  await postValidate(h, s, created.importId, {
    acknowledgeWarnings: options.acknowledgeWarnings,
  });
  await drainWorker(h.worker);
  const validation = await validationOf(h, s, created.importId);
  if (validation.status === 'FAILED') {
    throw new Error(`validation failed for import ${created.importId}: ${JSON.stringify(validation.errors)}`);
  }
  const approval = await approveOf(h, s, created.importId, {
    mappingHash: mapping.mapping_hash,
    validationHash: validation.validation_hash,
  });
  const executionRes = await executeOf(h, s, created.importId, approval.approval_token);
  expectStatus(executionRes, 200);
  const execution = dataOf<ExecutionData>(executionRes);
  await drainWorker(h.worker);
  const [status, profile, reconciliation, rejectedRows] = await Promise.all([
    statusOf(h, s, created.importId),
    profileOf(h, s, created.importId),
    reconciliationOf(h, s, created.importId),
    rejectedRowsOf(h, s, created.importId),
  ]);
  return {
    importId: created.importId,
    artifactId: created.artifactId,
    status,
    profile,
    mapping,
    validation,
    approval,
    execution,
    reconciliation,
    rejectedRows,
  };
}

// Full pipeline: upload, profile, map, validate, approve, execute, reconcile.
export async function importToComplete(
  h: ImportHarness,
  s: ImportSession,
  file: UploadFile,
  ir: (artifactId: Uuid) => MappingIr,
  options: FinishOptions = {},
): Promise<DriveResult> {
  const created = await startImport(h, s, file);
  return finishImport(h, s, created, ir(created.artifactId), options);
}

// ---------------------------------------------------------------- db assertions

async function tenantQuery<T>(
  h: ImportHarness,
  tenantId: Uuid,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  return h.db.asTenant(tenantId, fn);
}

// Published object types of a tenant in the shape proposeMapping consumes.
export async function publishedTargetTypes(
  h: ImportHarness,
  tenantId: Uuid,
): Promise<ImportTargetType[]> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<ImportTargetType>(
      `SELECT id, key, version, schema_json, status
       FROM public.object_types
       WHERE tenant_id = $1 AND status = 'published'
       ORDER BY key, version`,
      [tenantId],
    );
    return rows;
  });
}

export async function typeIdOf(h: ImportHarness, tenantId: Uuid, key: string): Promise<string> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM public.object_types
       WHERE tenant_id = $1 AND key = $2 AND status = 'published'
       ORDER BY version DESC
       LIMIT 1`,
      [tenantId, key],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error(`object type ${key} not found for tenant ${tenantId}`);
    return id;
  });
}

export async function objectsOfType(
  h: ImportHarness,
  s: ImportSession,
  typeKey: string,
): Promise<ObjectRecordData[]> {
  const typeId = await typeIdOf(h, s.tenant.tenantId, typeKey);
  const items: ObjectRecordData[] = [];
  let cursor: string | undefined;
  for (;;) {
    const query = cursor === undefined ? `type_id=${typeId}` : `type_id=${typeId}&cursor=${encodeURIComponent(cursor)}`;
    const res = await h.call(s, 'GET', `/v1/objects?${query}`);
    expectStatus(res, 200);
    const page = res.json() as {
      data: ObjectRecordData[];
      meta: { next_cursor: string | null };
    };
    items.push(...page.data);
    if (page.meta.next_cursor === null) return items;
    cursor = page.meta.next_cursor;
  }
}

export async function stagingRowsOf(
  h: ImportHarness,
  tenantId: Uuid,
  importId: Uuid,
): Promise<StagingRowData[]> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{
      id: string;
      table_key: string;
      row_number: string;
      source_row_key: string;
      payload: StagingRowData['payload'];
      validation_status: string;
      errors: readonly Record<string, unknown>[];
    }>(
      `SELECT id, table_key, row_number, source_row_key, payload, validation_status, errors
       FROM public.staging_rows WHERE import_id = $1 ORDER BY table_key, row_number`,
      [importId],
    );
    return rows.map((row) => ({ ...row, row_number: Number(row.row_number) }));
  });
}

export async function intentsOf(
  h: ImportHarness,
  tenantId: Uuid,
  importId: Uuid,
): Promise<RelationIntentData[]> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<RelationIntentData>(
      `SELECT id, staging_row_id, relation_type_key, target_type_key, lookup_field,
              lookup_value, on_missing, status, relation_id, error_code
       FROM public.staging_relation_intents WHERE import_id = $1 ORDER BY created_at, id`,
      [importId],
    );
    return rows;
  });
}

export async function lineageOf(
  h: ImportHarness,
  tenantId: Uuid,
  importId: Uuid,
): Promise<LineageRowData[]> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<LineageRowData>(
      `SELECT id, staging_row_id, object_id, mapping_revision_id, field_sources
       FROM public.source_row_lineage WHERE import_id = $1 ORDER BY created_at, id`,
      [importId],
    );
    return rows;
  });
}

export interface RelationRowData {
  readonly id: string;
  readonly relation_type_key: string;
  readonly source_id: string;
  readonly target_id: string;
}

export async function relationRowsOf(h: ImportHarness, tenantId: Uuid): Promise<RelationRowData[]> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<RelationRowData>(
      `SELECT r.id, t.key AS relation_type_key, r.source_id, r.target_id
       FROM public.object_relations r
       JOIN public.relation_types t
         ON t.tenant_id = r.tenant_id AND t.id = r.relation_type_id
       ORDER BY r.created_at, r.id`,
    );
    return rows;
  });
}

export async function objectRelationCount(h: ImportHarness, tenantId: Uuid): Promise<number> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.object_relations',
    );
    return rows[0]?.n ?? 0;
  });
}

export async function objectCountOfType(
  h: ImportHarness,
  tenantId: Uuid,
  typeKey: string,
): Promise<number> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM public.objects o
       JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
       WHERE o.tenant_id = $1 AND t.key = $2 AND o.deleted_at IS NULL`,
      [tenantId, typeKey],
    );
    return rows[0]?.n ?? 0;
  });
}

export async function importJobRow(
  h: ImportHarness,
  tenantId: Uuid,
  importId: Uuid,
): Promise<{ state: string; metadata: Record<string, unknown> }> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{ state: string; metadata: Record<string, unknown> }>(
      'SELECT state, metadata FROM public.import_jobs WHERE id = $1',
      [importId],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`import job ${importId} not found`);
    return row;
  });
}

// Enqueues one import task directly through ImportQueue, the same path the API
// uses. The queue upserts on import_id, so calling this for a task that is
// already queued is the at-least-once duplicate delivery the worker must
// absorb.
export async function enqueueTask(
  h: ImportHarness,
  s: ImportSession,
  importId: Uuid,
  task: ImportTask,
): Promise<void> {
  const correlationId = `qa-${randomUUID()}`;
  await h.handle.uow.withTenant(
    {
      tenantId: s.tenant.tenantId,
      principalId: s.tenant.principalId,
      requestId: correlationId,
      capabilities: new Set<Capability>(),
    },
    (tx) =>
      h.handle.queue.enqueue(tx, {
        import_id: importId,
        task,
        principal_id: s.tenant.principalId,
        correlation_id: correlationId,
      }),
  );
}

// Makes a retry-backoff queue item claimable immediately. Crash-resume tests
// use it instead of sleeping through the worker's backoff delay.
export async function clearQueueBackoff(h: ImportHarness, importId: Uuid): Promise<void> {
  await h.db.admin.query(
    'UPDATE worker_private.import_queue SET available_at = now() WHERE import_id = $1',
    [importId],
  );
}

// Count of COMMITTED import_batches rows for one import (F08 resume checks).
export async function committedBatchCount(
  h: ImportHarness,
  tenantId: Uuid,
  importId: Uuid,
): Promise<number> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.import_batches
       WHERE import_id = $1 AND state = 'COMMITTED'`,
      [importId],
    );
    return rows[0]?.n ?? 0;
  });
}

// Tenant-scoped row counts used by the F07 limit cases: a rejected upload must
// leave neither an import job nor a source artifact behind.
export async function importRowCounts(
  h: ImportHarness,
  tenantId: Uuid,
): Promise<{ jobs: number; artifacts: number }> {
  return tenantQuery(h, tenantId, async (client) => {
    const { rows } = await client.query<{ jobs: number; artifacts: number }>(
      `SELECT
         (SELECT count(*)::int FROM public.import_jobs) AS jobs,
         (SELECT count(*)::int FROM public.source_artifacts) AS artifacts`,
    );
    const row = rows[0];
    return { jobs: row?.jobs ?? 0, artifacts: row?.artifacts ?? 0 };
  });
}

// Every import must satisfy parsed = imported + quarantined + skipped on both
// the validation summary and the final reconciliation, and every imported
// object needs exactly one source_row_lineage row.
export function expectDispositionSum(counts: {
  parsed: number;
  imported: number;
  quarantined: number;
  skipped?: number;
  explicitly_skipped?: number;
}): void {
  const skipped = counts.explicitly_skipped ?? counts.skipped ?? 0;
  expect(counts.parsed).toBe(counts.imported + counts.quarantined + skipped);
}

export async function expectLineagePerObject(
  h: ImportHarness,
  tenantId: Uuid,
  importId: Uuid,
  importedCount: number,
): Promise<LineageRowData[]> {
  const rows = await lineageOf(h, tenantId, importId);
  expect(rows).toHaveLength(importedCount);
  const objectIds = new Set(rows.map((row) => row.object_id));
  expect(objectIds.size).toBe(importedCount);
  const stagingIds = new Set(rows.map((row) => row.staging_row_id));
  expect(stagingIds.size).toBe(importedCount);
  for (const row of rows) {
    expect(Object.keys(row.field_sources).length).toBeGreaterThan(0);
  }
  return rows;
}

export { errorCodeOf, sha256Hex };

// Picks one named file out of a loaded fixture and fails loudly when absent.
export function fixtureFile(fixture: LoadedFixture, name: string): UploadFile {
  const file = fixture.files.find((candidate) => candidate.name === name);
  if (file === undefined) {
    throw new Error(`fixture ${fixture.fixture} has no file ${name}`);
  }
  return { bytes: file.bytes, filename: file.name, sha256: file.sha256 };
}
