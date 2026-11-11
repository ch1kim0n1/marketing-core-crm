import { Pool } from 'pg';

import { createAuthorizer } from '@bc/authz';
import type {
  AccessReader,
  AgentActionLogReader,
  AgentAuthorityRepository,
  AgentPlanRepository,
  ConnectorRepository,
  ConnectorSyncQueue,
  PlaybookRepository,
  SetupQueue,
  SetupRepository,
  DiagnosticsRepository,
  ManagementReader,
  ApiKeyRepository,
  CustomFieldEditor,
  CustomFieldRepository,
  HistoryRepository,
  InvitationRepository,
  MemberAdminRepository,
  RetentionReader,
  PreferencesRepository,
  RecoveryRepository,
  WebhookDispatchStore,
  WebhookRepository,
  WorkspaceAiSettingsRepository,
  WorkspaceLifecycle,
  WorkspaceSettingsRepository,
  WorkspaceProvisioner,
  AuditReader,
  Authorizer,
  IdempotencyStore,
  ImportQueue,
  ImportRepository,
  ObjectRepository,
  ObjectTypeRepository,
  RelationRepository,
  RelationTypeReader,
  UnitOfWork,
} from '@bc/contracts';

import { createAccessReader } from './repositories/access.ts';
import { createApiKeyRepository } from './repositories/api-keys.ts';
import { createCustomFieldRepository } from './repositories/custom-fields.ts';
import { createHistoryRepository } from './repositories/history.ts';
import {
  createAgentActionLogReader,
  createAgentAuthorityRepository,
  createAgentPlanRepository,
  createManagementReader,
} from './repositories/agent-plans.ts';
import { createPlaybookRepository, createSetupQueue, createSetupRepository } from './repositories/setup-playbooks.ts';
import { createConnectorRepository, createConnectorSyncQueue, createDiagnosticsRepository } from './repositories/connectors.ts';
import { createMemberAdminRepository } from './repositories/members.ts';
import { createInvitationRepository } from './repositories/invitations.ts';
import { createWorkspaceLifecycle } from './repositories/lifecycle.ts';
import { createRetentionReader } from './repositories/retention.ts';
import { createCustomFieldEditor, createWorkspaceAiSettingsRepository } from './repositories/ai-settings.ts';
import { createWorkspaceProvisioner } from './repositories/workspaces.ts';
import { createRecoveryRepository } from './repositories/recovery.ts';
import { createPreferencesRepository } from './repositories/preferences.ts';
import { createRelationTypeReader } from './repositories/relation-types.ts';
import { createWebhookDispatchStore, createWebhookRepository } from './repositories/webhooks.ts';
import { createWorkspaceSettingsRepository } from './repositories/workspace-settings.ts';
import { createImportQueue } from './import-queue.ts';
import { createImportRepository } from './repositories/imports.ts';
import { createAuditReader } from './repositories/audit.ts';
import { createIdempotencyStore } from './repositories/idempotency.ts';
import { createObjectRepository } from './repositories/objects.ts';
import { createObjectTypeRepository } from './repositories/object-types.ts';
import { createRelationRepository } from './repositories/relations.ts';
import { createSchemaValidator, type SchemaValidator } from './schema.ts';
import { createUnitOfWork } from './uow.ts';

export interface CreateDbConfig {
  databaseUrl: string;
  /** pg.Pool size for the runtime role. Default 10. */
  poolMax?: number;
  /** Idempotency key lifetime in milliseconds. Default 24 hours. */
  idempotencyTtlMs?: number;
}

export interface DbHandle {
  uow: UnitOfWork;
  objectTypes: ObjectTypeRepository;
  objects: ObjectRepository;
  relations: RelationRepository;
  idempotency: IdempotencyStore;
  authorizer: Authorizer;
  audit: AuditReader;
  access: AccessReader;
  preferences: PreferencesRepository;
  recovery: RecoveryRepository;
  workspaces: WorkspaceProvisioner;
  imports: ImportRepository;
  queue: ImportQueue;
  history: HistoryRepository;
  customFields: CustomFieldRepository;
  apiKeys: ApiKeyRepository;
  webhooks: WebhookRepository;
  webhookDispatch: WebhookDispatchStore;
  workspaceSettings: WorkspaceSettingsRepository;
  relationTypes: RelationTypeReader;
  /** M11a */
  members: MemberAdminRepository;
  invitations: InvitationRepository;
  lifecycle: WorkspaceLifecycle;
  retention: RetentionReader;
  aiSettings: WorkspaceAiSettingsRepository;
  customFieldEditor: CustomFieldEditor;
  /** M11b */
  agentPlans: AgentPlanRepository;
  agentAuthority: AgentAuthorityRepository;
  agentActions: AgentActionLogReader;
  management: ManagementReader;
  /** M11c */
  connectors: ConnectorRepository;
  connectorQueue: ConnectorSyncQueue;
  diagnostics: DiagnosticsRepository;
  /** M11d */
  setup: SetupRepository;
  setupQueue: SetupQueue;
  playbooks: PlaybookRepository;
  /** Pool for invitation acceptance, which runs outside a tenant unit of work. */
  runtimePool: Pool;
  close(): Promise<void>;
}

// Builds the domain-ports surface on one pg.Pool. The pool must connect as a
// least-privilege runtime role (bc_runtime in dev); RLS does the tenant
// isolation and withTenant sets the verified tenant context per transaction.
export function createDb(config: CreateDbConfig): DbHandle {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax ?? 10,
  });
  const validator: SchemaValidator = createSchemaValidator();
  return {
    uow: createUnitOfWork(pool),
    objectTypes: createObjectTypeRepository(validator),
    objects: createObjectRepository(validator),
    relations: createRelationRepository(),
    idempotency: createIdempotencyStore(config.idempotencyTtlMs),
    authorizer: createAuthorizer(),
    audit: createAuditReader(),
    access: createAccessReader(),
    preferences: createPreferencesRepository(),
    recovery: createRecoveryRepository(),
    workspaces: createWorkspaceProvisioner(pool),
    imports: createImportRepository(),
    queue: createImportQueue(pool),
    history: createHistoryRepository(),
    customFields: createCustomFieldRepository(validator),
    apiKeys: createApiKeyRepository(),
    webhooks: createWebhookRepository(),
    webhookDispatch: createWebhookDispatchStore(pool),
    workspaceSettings: createWorkspaceSettingsRepository(),
    relationTypes: createRelationTypeReader(),
    members: createMemberAdminRepository(),
    invitations: createInvitationRepository(),
    lifecycle: createWorkspaceLifecycle(),
    retention: createRetentionReader(),
    aiSettings: createWorkspaceAiSettingsRepository(),
    customFieldEditor: createCustomFieldEditor(),
    agentPlans: createAgentPlanRepository(),
    agentAuthority: createAgentAuthorityRepository(),
    agentActions: createAgentActionLogReader(),
    management: createManagementReader(),
    connectors: createConnectorRepository(),
    connectorQueue: createConnectorSyncQueue(pool),
    diagnostics: createDiagnosticsRepository(),
    setup: createSetupRepository(),
    setupQueue: createSetupQueue(pool),
    playbooks: createPlaybookRepository(),
    runtimePool: pool,
    close: () => pool.end(),
  };
}
