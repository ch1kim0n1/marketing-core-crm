import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  DomainError,
  type AccessReader,
  type AgentActionLogReader,
  type AgentAuthorityRepository,
  type AgentPlanRepository,
  type ApiKeyDirectory,
  type ApiKeyRepository,
  type CustomFieldEditor,
  type InvitationAcceptor,
  type InvitationDirectory,
  type InvitationRepository,
  type MemberAdminRepository,
  type PreferencesRepository,
  type RecoveryRepository,
  type RetentionPolicyConfig,
  type RetentionReader,
  type WorkspaceAiSettingsRepository,
  type WorkspaceLifecycle,
  type WorkspaceProvisioner,
  type ArtifactStore,
  type AuditReader,
  type Authorizer,
  type Capability,
  type ConnectorRepository,
  type CustomFieldRepository,
  type DiagnosticsRepository,
  type HistoryRepository,
  type IdempotencyStore,
  type ImportQueue,
  type ImportRepository,
  type ManagementReader,
  type ObjectRepository,
  type ObjectTypeRepository,
  type PlaybookRepository,
  type RelationRepository,
  type RelationTypeReader,
  type SetupQueue,
  type SetupRepository,
  type TenantContext,
  type TenantTx,
  type UnitOfWork,
  type WebhookRepository,
  type WorkspaceSettingsRepository,
} from '@bc/contracts';

import type { TokenVerifier } from './auth.ts';
import type { ConnectorProvidersPort } from './connectors/ports.ts';
import type { AssistantConfig, AssistantModel } from './assistant/model.ts';
import type { MappingValidator } from './imports.ts';
import { successEnvelope } from './envelope.ts';
import { buildIdempotencyKey } from './idempotency.ts';
import type { TenantResolver } from './tenancy.ts';
import { toApiAuditEvent, toApiObjectRecord, toApiObjectType, toApiRelation } from './types.ts';
import {
  optionalUuidQuery,
  parseCursorQuery,
  parseExpectedVersion,
  parseFilterQuery,
  parseLimitQuery,
  parseObjectCreate,
  parseObjectPatch,
  parseObjectTypeCreate,
  parseRelationCreate,
  uuidParam,
  validationFailed,
} from './validate.ts';

export interface ApiDeps {
  readonly verifier: TokenVerifier;
  readonly tenants: TenantResolver;
  readonly uow: UnitOfWork;
  readonly objectTypes: ObjectTypeRepository;
  readonly objects: ObjectRepository;
  readonly relations: RelationRepository;
  readonly idempotency: IdempotencyStore;
  readonly authorizer: Authorizer;
  readonly audit: AuditReader;
  readonly imports: ImportRepository;
  readonly importQueue: ImportQueue;
  readonly artifacts: ArtifactStore;
  readonly importMaxBytes: number;
  readonly mapping: MappingValidator;
  /** Read-only workspace directory for GET /v1/workspace/members (v9). */
  readonly access?: AccessReader;
  /** Own interface preferences for /v1/me/preferences (v10). */
  readonly preferences?: PreferencesRepository;
  /** Import history, restore and rollback for contract v10.1. */
  readonly recovery?: RecoveryRepository;
  /** Lists and creates workspaces for GET and POST /v1/workspaces (v11). */
  readonly workspaces?: WorkspaceProvisioner;
  /** Assistant model and daily cap; absent model means model_unavailable. */
  readonly assistant?: AssistantConfig;
  /** Injectable clock for export expiry and assistant timestamps. */
  readonly now?: () => Date;
  /** M10 record history, lineage and graph (contract v12). */
  readonly history?: HistoryRepository;
  /** M10 custom fields on object types (contract v12). */
  readonly customFields?: CustomFieldRepository;
  /** M10 customer API keys, tenant scoped (contract v12). */
  readonly apiKeys?: ApiKeyRepository;
  /** M10 cross-tenant API key lookup through auth_private (contract v12). */
  readonly apiKeyDirectory?: ApiKeyDirectory;
  /** M10 outgoing webhooks (contract v12). */
  readonly webhooks?: WebhookRepository;
  /** M10 per-workspace model key settings (contract v12). */
  readonly workspaceSettings?: WorkspaceSettingsRepository;
  /** BC_SECRET_KEY parsed to 32 bytes; null when unset. Seals model keys and webhook secrets. */
  readonly secretKey?: Buffer | null;
  /** WEBHOOK_ALLOW_INSECURE=1 relaxes webhook URL rules for local development. */
  readonly webhookAllowInsecure?: boolean;
  /** Builds a model for one request from a workspace BYOK key (contract v12). */
  readonly modelForKey?: (apiKey: string, model: string) => AssistantModel;
  /** M10 v12.1: relation type id to key, for graph edges and export files. */
  readonly relationTypes: RelationTypeReader;
  /** M11a: standard roles and member administration (contract v13). */
  readonly members?: MemberAdminRepository;
  /** M11a: workspace invitations created and managed inside a tenant (contract v13). */
  readonly invitations?: InvitationRepository;
  /** M11a: resolver-pool token lookup for POST /v1/invitations/accept (contract v13). */
  readonly invitationDirectory?: InvitationDirectory;
  /** M11a: runtime-pool accept operation outside a tenant unit of work (contract v13). */
  readonly invitationAcceptor?: InvitationAcceptor;
  /** M11a: workspace soft delete (contract v13). */
  readonly lifecycle?: WorkspaceLifecycle;
  /** M11a: retention facts for GET /v1/workspace/retention (contract v13). */
  readonly retention?: RetentionReader;
  /** M11a: AI on/off switch for the assistant (contract v13). */
  readonly aiSettings?: WorkspaceAiSettingsRepository;
  /** M11a: custom field rename and archive (contract v13). */
  readonly customFieldEditor?: CustomFieldEditor;
  /** M11a: retention day counts from env; defaults 30/365/30. */
  readonly retentionPolicy?: RetentionPolicyConfig;
  /** M11a: public web app URL used in invitation accept_url; default http://localhost:3000. */
  readonly webPublicUrl?: string;
  /** M11b: governed agent plans (contract v14). */
  readonly agentPlans?: AgentPlanRepository;
  readonly agentAuthority?: AgentAuthorityRepository;
  readonly agentActions?: AgentActionLogReader;
  readonly management?: ManagementReader;
  /** M11b: plan lifetime in hours, env AGENT_PLAN_TTL_HOURS, default 24. */
  readonly agentPlanTtlHours?: number;
  /** M11b: JSON Schema validator for dry-run plan data checks. */
  readonly schemaValidator?: {
    validateData(schema: Record<string, unknown>, data: Record<string, unknown>): void;
  };
  /** M11c: connector accounts, OAuth states and sync runs (contract v15). */
  readonly connectors?: ConnectorRepository;
  /** M11c: readiness collect and diagnostic snapshots (contract v15). */
  readonly diagnostics?: DiagnosticsRepository;
  /** M11c: provider definitions; absent means every provider is unconfigured. */
  readonly connectorProviders?: ConnectorProvidersPort;
  /** M11c: OAuth redirect URI; defaults to `${webPublicUrl}/connect/callback`. */
  readonly connectorConfig?: { readonly redirectUrl: string };
  /** M11d: one-click setup runs and queue (contract v16). */
  readonly setup?: SetupRepository;
  readonly setupQueue?: SetupQueue;
  /** M11d: playbooks and playbook runs (contract v16). */
  readonly playbooks?: PlaybookRepository;
  /** M11d: setup orchestrator thresholds from env. */
  readonly setupConfig?: SetupConfig;
}

/** M11d setup thresholds. autoEnabled false keeps every import for a person to finish. */
export interface SetupConfig {
  readonly minConfidence: number;
  readonly maxInvalidPercent: number;
  readonly maxInvalidRows: number;
  readonly tickMs: number;
  readonly autoEnabled: boolean;
}

export const DEFAULT_SETUP_CONFIG: SetupConfig = {
  minConfidence: 0.8,
  maxInvalidPercent: 5,
  maxInvalidRows: 200,
  tickMs: 5000,
  autoEnabled: true,
};

export function setupConfigOf(deps: ApiDeps): SetupConfig {
  return deps.setupConfig ?? DEFAULT_SETUP_CONFIG;
}

const IDEMPOTENCY_HEADER = 'idempotency-key';
const DEFAULT_PAGE_LIMIT = 50;

// M11a retention defaults (contract v13 section 5): uploads 30 days, audit
// 365 days, deleted workspaces purged 30 days after deletion.
export const DEFAULT_RETENTION_POLICY: RetentionPolicyConfig = {
  upload_days: 30,
  audit_days: 365,
  purge_days: 30,
};

export function retentionPolicyOf(deps: ApiDeps): RetentionPolicyConfig {
  return deps.retentionPolicy ?? DEFAULT_RETENTION_POLICY;
}

interface WriteOutput {
  readonly status: number;
  readonly body: unknown;
}

export function tenantContext(request: FastifyRequest): TenantContext {
  const ctx = request.bcTenant;
  if (ctx === null) {
    throw new DomainError('UNAUTHENTICATED', 'Missing tenant context');
  }
  return ctx;
}

export function requireIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers[IDEMPOTENCY_HEADER];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (typeof key !== 'string' || key.length < 1 || key.length > 128) {
    throw new DomainError('VALIDATION_ERROR', 'Idempotency-Key header is required', [
      { path: 'Idempotency-Key', reason: 'required' },
    ]);
  }
  return key;
}

// Capability checks must use the grants UnitOfWork loaded inside the tenant
// transaction when the tx carries them (ScopedTenantTx from @bc/db). The
// resolver-supplied set is only a fallback for stores that do not load grants.
export function effectiveCapabilities(tx: TenantTx, ctx: TenantContext): ReadonlySet<Capability> {
  const scoped = tx as TenantTx & { capabilities?: ReadonlySet<Capability> };
  return scoped.capabilities ?? ctx.capabilities;
}

export function requireCapability(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  capability: Capability,
  resourceType: string,
): void {
  // API key rules (contract v12 section 5) apply on top of grants no matter
  // which capability set the transaction loaded: read keys may only read,
  // and no key may manage workspace settings.
  if (ctx.keyScope !== undefined) {
    if (capability === 'workspace:admin' || capability === 'workspace:owner') {
      throw new DomainError('FORBIDDEN', 'API keys cannot manage workspace settings.');
    }
    if (ctx.keyScope === 'read' && capability !== 'object:read' && capability !== 'audit:read') {
      throw new DomainError('FORBIDDEN', 'API keys with read scope can only read.');
    }
  }
  deps.authorizer.require(
    { ...ctx, capabilities: effectiveCapabilities(tx, ctx) },
    capability,
    resourceType,
  );
}

export async function runRead<T>(
  deps: ApiDeps,
  ctx: TenantContext,
  capability: Capability,
  resourceType: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, capability, resourceType);
    return fn(tx);
  });
}

export async function runWrite(
  deps: ApiDeps,
  ctx: TenantContext,
  request: FastifyRequest,
  operation: string,
  capability: Capability,
  resourceType: string,
  handler: (tx: TenantTx, ctx: TenantContext) => Promise<WriteOutput>,
): Promise<WriteOutput> {
  const key = requireIdempotencyKey(request);
  const payload = { params: request.params, body: request.body ?? null };
  const idemKey = buildIdempotencyKey({
    principalId: ctx.principalId,
    operation,
    key,
    payload,
  });
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, capability, resourceType);
    const existing = await deps.idempotency.lookup(tx, idemKey);
    if (existing !== null) return existing;
    const result = await handler(tx, ctx);
    await deps.idempotency.save(tx, idemKey, result);
    return result;
  });
}

function queryRecord(request: FastifyRequest): Record<string, unknown> {
  return isPlainQuery(request.query) ? request.query : {};
}

function isPlainQuery(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function registerDataRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get('/object-types', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = queryRecord(request);
    const status = query.status;
    const statusFilter =
      status === undefined
        ? undefined
        : status === 'draft' || status === 'published' || status === 'retired'
          ? status
          : validationFailed([{ path: 'status', reason: 'invalid' }]);
    const types = await runRead(deps, ctx, 'object:read', 'object_type', (tx) =>
      deps.objectTypes.list(tx, statusFilter === undefined ? {} : { status: statusFilter }),
    );
    return reply.send(successEnvelope(types.map(toApiObjectType), ctx.requestId));
  });

  app.post('/object-types', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseObjectTypeCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createObjectType',
      'schema:write',
      'object_type',
      async (tx, writeCtx) => {
        const created = await deps.objectTypes.createDraft(tx, input);
        return {
          status: 200,
          body: successEnvelope(toApiObjectType(created), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/object-types/:id/publish', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseExpectedVersion(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'publishObjectType',
      'schema:write',
      'object_type',
      async (tx, writeCtx) => {
        const published = await deps.objectTypes.publish(tx, id, input.expected_version);
        return {
          status: 200,
          body: successEnvelope(toApiObjectType(published), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/objects', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = queryRecord(request);
    const typeId = optionalUuidQuery(query.type_id, 'type_id');
    const filter = parseFilterQuery(query.filter);
    const cursor = parseCursorQuery(query.cursor);
    const limit = parseLimitQuery(query.limit) ?? DEFAULT_PAGE_LIMIT;
    const page = await runRead(deps, ctx, 'object:read', 'object', (tx) =>
      deps.objects.list(tx, { type_id: typeId, filter, cursor, limit }),
    );
    return reply.send(
      successEnvelope(page.items.map(toApiObjectRecord), ctx.requestId, page.nextCursor),
    );
  });

  app.post('/objects', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseObjectCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createObject',
      'object:create',
      'object',
      async (tx, writeCtx) => {
        const created = await deps.objects.create(tx, {
          type_id: input.type_id,
          data: input.data,
          ...(input.source_ref !== undefined ? { source_ref: input.source_ref } : {}),
        });
        return {
          status: 200,
          body: successEnvelope(toApiObjectRecord(created), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/objects/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const record = await runRead(deps, ctx, 'object:read', 'object', (tx) =>
      deps.objects.get(tx, id),
    );
    if (record === null) {
      throw new DomainError('NOT_FOUND', 'Object not found');
    }
    return reply.send(successEnvelope(toApiObjectRecord(record), ctx.requestId));
  });

  app.get('/objects/:id/relations', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const relations = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const record = await deps.objects.get(tx, id);
      if (record === null) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      return deps.relations.listForObject(tx, id);
    });
    return reply.send(successEnvelope(relations.map(toApiRelation), ctx.requestId));
  });

  app.patch('/objects/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseObjectPatch(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'patchObject',
      'object:update',
      'object',
      async (tx, writeCtx) => {
        const updated = await deps.objects.update(tx, id, {
          expectedVersion: input.expected_version,
          patch: input.patch,
        });
        return {
          status: 200,
          body: successEnvelope(toApiObjectRecord(updated), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.delete('/objects/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseExpectedVersion(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'archiveObject',
      'object:archive',
      'object',
      async (tx, writeCtx) => {
        const archived = await deps.objects.archive(tx, id, input.expected_version);
        return {
          status: 200,
          body: successEnvelope(toApiObjectRecord(archived), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/relations', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseRelationCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createRelation',
      'relation:create',
      'relation',
      async (tx, writeCtx) => {
        const created = await deps.relations.create(tx, {
          relation_type_id: input.relation_type_id,
          source_id: input.source_id,
          target_id: input.target_id,
        });
        return {
          status: 200,
          body: successEnvelope(toApiRelation(created), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.delete('/relations/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const result = await runWrite(
      deps,
      ctx,
      request,
      'deleteRelation',
      'relation:create',
      'relation',
      async (tx, writeCtx) => {
        const deleted = await deps.relations.delete(tx, id);
        return {
          status: 200,
          body: successEnvelope(toApiRelation(deleted), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/audit', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = queryRecord(request);
    const resourceId = optionalUuidQuery(query.resource_id, 'resource_id');
    const cursor = parseCursorQuery(query.cursor);
    const limit = parseLimitQuery(query.limit) ?? DEFAULT_PAGE_LIMIT;
    const page = await runRead(deps, ctx, 'audit:read', 'audit_event', (tx) =>
      deps.audit.list(tx, { resource_id: resourceId, cursor, limit }),
    );
    return reply.send(
      successEnvelope(page.items.map(toApiAuditEvent), ctx.requestId, page.nextCursor),
    );
  });
}
