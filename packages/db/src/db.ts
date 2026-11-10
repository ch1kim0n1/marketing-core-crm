import { Pool } from 'pg';

import { createAuthorizer } from '@bc/authz';
import type {
  AccessReader,
  PreferencesRepository,
  RecoveryRepository,
  WorkspaceProvisioner,
  AuditReader,
  Authorizer,
  IdempotencyStore,
  ImportQueue,
  ImportRepository,
  ObjectRepository,
  ObjectTypeRepository,
  RelationRepository,
  UnitOfWork,
} from '@bc/contracts';

import { createAccessReader } from './repositories/access.ts';
import { createWorkspaceProvisioner } from './repositories/workspaces.ts';
import { createRecoveryRepository } from './repositories/recovery.ts';
import { createPreferencesRepository } from './repositories/preferences.ts';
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
    close: () => pool.end(),
  };
}
