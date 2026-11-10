import { createHash } from 'node:crypto';

import { stableStringify } from '@bc/domain';
import type {
  ArtifactStore,
  Capability,
  CompiledPlan,
  FilterAst,
  ImportJob,
  ImportJobMetadata,
  ImportQueue,
  ImportRepository,
  ImportTask,
  MappingRevisionRecord,
  ObjectRepository,
  ObjectTypeRepository,
  QueueItem,
  RelationIntent,
  RelationRepository,
  RelationIntentInput,
  RowError,
  StagingRow,
  StagingRowInput,
  TenantTx,
  UnitOfWork,
  Uuid,
  ValidationSummary,
} from '@bc/contracts';
import { DomainError } from '@bc/contracts';
import {
  applyPlan,
  compileMapping,
  compiledPlanSha256,
  ImportError,
  parseArtifact,
  profileArtifact,
  proposeMapping,
  sourceRowKey,
  type CompiledPlanWithSchema,
  type ImportLimits,
} from '@bc/migration-core';

export const LEASE_SECONDS = 120;
export const MAX_ATTEMPTS = 5;
const STAGING_CHUNK = 200;
const INTENT_CHUNK = 100;

// Structural subset of @bc/db DbHandle. The merged DbHandle satisfies this
// once db ships imports and queue; the cast sites are marked in main and tests.
export interface WorkerDb {
  uow: UnitOfWork;
  imports: ImportRepository;
  queue: ImportQueue;
  objects: ObjectRepository;
  relations: RelationRepository;
  objectTypes: ObjectTypeRepository;
}

export interface WorkerStepEvent {
  level: 'info' | 'warn' | 'error';
  msg: string;
  import_id?: Uuid;
  tenant_id?: Uuid;
  task?: string;
  correlation_id?: string;
}

export interface WorkerDeps {
  db: WorkerDb;
  store: ArtifactStore;
  limits: ImportLimits;
  batchSize: number;
  hooks?: {
    afterBatchCommit?(importId: Uuid, batchNumber: number): Promise<void>;
  };
  onEvent?(event: WorkerStepEvent): void;
}

export interface Worker {
  runOnce(): Promise<boolean>;
  runLoop(signal: AbortSignal, pollMs?: number): Promise<void>;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function tenantContext(item: QueueItem) {
  return {
    tenantId: item.tenant_id,
    principalId: item.principal_id,
    requestId: item.correlation_id,
    capabilities: new Set<Capability>(),
  };
}

async function withJob<T>(
  deps: WorkerDeps,
  item: QueueItem,
  fn: (tx: TenantTx, job: ImportJob | null) => Promise<T>,
): Promise<T> {
  return deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    const job = await deps.db.imports.getJob(tx, item.import_id);
    return fn(tx, job);
  });
}

async function transitionJob(
  deps: WorkerDeps,
  item: QueueItem,
  from: ImportJob['state'],
  to: ImportJob['state'],
  metadataPatch?: ImportJobMetadata,
): Promise<ImportJob | null> {
  return deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    const job = await deps.db.imports.getJob(tx, item.import_id);
    if (job === null || job.state !== from) return null;
    return deps.db.imports.transition(tx, job.id, {
      from,
      to,
      expectedRevision: job.job_revision,
      actor: item.principal_id,
      metadataPatch,
    });
  });
}

async function failJob(
  deps: WorkerDeps,
  item: QueueItem,
  code: string,
  message: string,
): Promise<void> {
  try {
    await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
      const job = await deps.db.imports.getJob(tx, item.import_id);
      if (job === null) return;
      const allowed = job.state !== 'COMPLETE' && job.state !== 'FAILED' && job.state !== 'CANCELLED' && job.state !== 'NEEDS_REVIEW';
      if (!allowed) return;
      await deps.db.imports.transition(tx, job.id, {
        from: job.state,
        to: 'FAILED',
        expectedRevision: job.job_revision,
        actor: item.principal_id,
        metadataPatch: { error: { code, message: message.slice(0, 500) } },
      });
    });
  } catch {
    // Best effort: a revoked principal or terminal state cannot record the
    // failure. The queue item is still retired by the caller.
  }
}

// ---------------------------------------------------------------- profile

async function runProfile(deps: WorkerDeps, item: QueueItem): Promise<void> {
  const entered = await withJob(deps, item, async (tx, job) => {
    if (job === null) return 'missing' as const;
    if (job.state === 'UPLOADED') {
      await deps.db.imports.transition(tx, job.id, {
        from: 'UPLOADED',
        to: 'SCANNING',
        expectedRevision: job.job_revision,
        actor: item.principal_id,
      });
      return 'scanning' as const;
    }
    if (job.state === 'SCANNING') return 'scanning' as const;
    // PROFILED means a previous attempt crashed between the two transitions;
    // metadata was already patched before they ran, so only the tail remains.
    if (job.state === 'PROFILED') {
      await deps.db.imports.transition(tx, job.id, {
        from: 'PROFILED',
        to: 'MAPPING_PROPOSED',
        expectedRevision: job.job_revision,
        actor: item.principal_id,
      });
      return 'done' as const;
    }
    return 'skip' as const;
  });
  if (entered === 'done' || entered === 'skip' || entered === 'missing') return;

  const context = await withJob(deps, item, async (tx, job) => {
    if (job === null) return null;
    const artifact = await deps.db.imports.getArtifact(tx, job.artifact_id);
    return artifact;
  });
  if (context === null) {
    await failJob(deps, item, 'NOT_FOUND', 'Import artifact not found');
    return;
  }

  const parsed = await parseArtifact({
    bytes: deps.store.read(context.storage_key),
    filename: context.metadata.filename,
    limits: deps.limits,
    encodingAck: 'windows-1252',
  });
  if (parsed.sha256 !== context.sha256) {
    throw new ImportError('VALIDATION_ERROR', 'Artifact bytes do not match the recorded sha256');
  }
  const profile = await profileArtifact(parsed);

  const prior = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
    deps.db.imports.findPriorImportBySha(tx, context.sha256, item.import_id),
  );
  const profileRecord = profile as unknown as Record<string, unknown>;
  if (prior !== null) {
    const warnings = Array.isArray(profileRecord.warnings) ? [...(profileRecord.warnings as string[])] : [];
    if (!warnings.includes('DUPLICATE_ARTIFACT')) warnings.push('DUPLICATE_ARTIFACT');
    profileRecord.warnings = warnings;
  }

  // Deterministic suggestions: one proposal per table, so the person starts from a sensible
  // mapping instead of a blank one. No model is involved; the person still reviews and saves.
  try {
    profileRecord.suggested_mappings = await suggestMappings(deps, item, context.id, profile);
  } catch {
    // A failed suggestion is not a failed profile: the person can map by hand.
    profileRecord.suggested_mappings = [];
  }

  // Metadata is patched while still SCANNING so a crash at any later point
  // leaves a consistent job: PROFILED implies the profile is stored.
  await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    await deps.db.imports.patchMetadata(tx, item.import_id, {
      profile: profileRecord,
      ...(prior !== null ? { prior_import_id: prior.id } : {}),
    });
  });
  await transitionJob(deps, item, 'SCANNING', 'PROFILED');
  await transitionJob(deps, item, 'PROFILED', 'MAPPING_PROPOSED');
}

async function suggestMappings(
  deps: WorkerDeps,
  item: QueueItem,
  artifactId: Uuid,
  profile: Awaited<ReturnType<typeof profileArtifact>>,
): Promise<unknown[]> {
  return deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    const targetTypes = (await deps.db.objectTypes.listPublished(tx)).map((type) => ({
      id: type.id,
      key: type.key,
      version: type.version,
      schema_json: type.schema_json,
      status: type.status,
    }));
    // Relation type keys look like contact_company. Check only pairs of types that could
    // matter: every pair among the published types, looked up by key.
    const relationTypeKeys: string[] = [];
    if (profile.tables.some((table) => table.relation_candidates.length > 0)) {
      const keys = [...new Set(targetTypes.map((type) => type.key))];
      for (const a of keys) {
        for (const b of keys) {
          if (a === b) continue;
          const found = await deps.db.imports.getRelationTypeByKey(tx, `${a}_${b}`);
          if (found !== null) relationTypeKeys.push(found.key);
        }
      }
    }
    const suggestions: unknown[] = [];
    const first = proposeMapping({ artifactId, profile, targetTypes, relationTypeKeys });
    if (first !== null) suggestions.push(first);
    for (const table of profile.tables) {
      if (first !== null && first.source.table === table.key) continue;
      const single = proposeMapping({
        artifactId,
        profile: { ...profile, tables: [table] },
        targetTypes,
        relationTypeKeys: [],
      });
      if (single !== null) suggestions.push(single);
    }
    return suggestions;
  });
}

// ---------------------------------------------------------------- validate

interface ValidateContext {
  job: ImportJob;
  mapping: MappingRevisionRecord;
  artifactSha256: string;
  storageKey: string;
  filename: string;
}

async function loadValidateContext(deps: WorkerDeps, item: QueueItem): Promise<ValidateContext | null> {
  return withJob(deps, item, async (tx, job) => {
    if (job === null || job.state !== 'VALIDATING') return null;
    const mapping = await deps.db.imports.getCurrentMapping(tx, item.import_id);
    if (mapping === null) {
      throw new DomainError('VALIDATION_ERROR', 'Import has no mapping revision');
    }
    const artifact = await deps.db.imports.getArtifact(tx, job.artifact_id);
    if (artifact === null) {
      throw new DomainError('VALIDATION_ERROR', 'Import artifact not found');
    }
    return {
      job,
      mapping,
      artifactSha256: artifact.sha256,
      storageKey: artifact.storage_key,
      filename: artifact.metadata.filename,
    };
  });
}

function keySetString(key: string[] | null): string | null {
  return key === null ? null : JSON.stringify(key);
}

async function existingKeySet(
  deps: WorkerDeps,
  item: QueueItem,
  plan: CompiledPlanWithSchema,
): Promise<Set<string>> {
  const keys = new Set<string>();
  if (plan.key.length === 0) return keys;
  let cursor: string | undefined;
  for (;;) {
    const page = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
      deps.db.objects.list(tx, { type_id: plan.target_type_id, cursor, limit: 100 }),
    );
    for (const object of page.items) {
      const parts = plan.key.map((field) => {
        const value = object.data[field];
        return value === null || value === undefined ? '' : String(value);
      });
      if (parts.every((p) => p !== '')) keys.add(JSON.stringify(parts));
    }
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return keys;
}

function rowError(tableKey: string, rowNumber: number, error: { error_code: string; field: string; remediation: string }): RowError {
  return {
    table_key: tableKey,
    row_number: rowNumber,
    error_code: error.error_code,
    field: error.field,
    remediation: error.remediation,
  };
}

async function runValidate(deps: WorkerDeps, item: QueueItem): Promise<void> {
  // A previous attempt may have crashed after VALIDATED but before
  // AWAITING_APPROVAL; finish that transition without re-validating.
  const preflight = await withJob(deps, item, async (tx, job) => {
    if (job === null) return 'done' as const;
    if (job.state === 'VALIDATED') {
      const run = await deps.db.imports.getLatestValidationRun(tx, item.import_id);
      return run !== null && (run.status === 'VALID' || run.status === 'WARNINGS')
        ? ('promote' as const)
        : ('done' as const);
    }
    return job.state === 'VALIDATING' ? ('work' as const) : ('done' as const);
  });
  if (preflight === 'promote') {
    await transitionJob(deps, item, 'VALIDATED', 'AWAITING_APPROVAL');
    return;
  }
  if (preflight !== 'work') return;

  const context = await loadValidateContext(deps, item);
  if (context === null) return;

  // Clear staging before any fallible work so a fatal error cannot leave rows
  // from a previous validation run behind.
  await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    await deps.db.imports.clearStaging(tx, item.import_id);
  });

  const parsed = await parseArtifact({
    bytes: deps.store.read(context.storageKey),
    filename: context.filename,
    limits: deps.limits,
    encodingAck: 'windows-1252',
  });
  if (parsed.sha256 !== context.artifactSha256) {
    throw new ImportError('VALIDATION_ERROR', 'Artifact bytes do not match the recorded sha256');
  }

  const table = parsed.tables.find((t) => t.key === context.mapping.ir_json.source.table);
  if (table === undefined) {
    throw new DomainError('VALIDATION_ERROR', `Source table "${context.mapping.ir_json.source.table}" is not in the artifact`);
  }

  const ir = context.mapping.ir_json;
  const targetType = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
    deps.db.objectTypes.getPublished(tx, ir.target_type, ir.target_type_version),
  );
  if (targetType === null) {
    throw new DomainError('VALIDATION_ERROR', `Target type ${ir.target_type} version ${ir.target_type_version} is not published`);
  }

  const distinctRelationTypes = [...new Set(ir.relationships.map((r) => r.relation_type))];
  const relationTypeKeys = await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    const keys: string[] = [];
    for (const key of distinctRelationTypes) {
      if ((await deps.db.imports.getRelationTypeByKey(tx, key)) !== null) keys.push(key);
    }
    return keys;
  });

  const plan = compileMapping({
    ir,
    irSha256: context.mapping.ir_sha256,
    artifactSha256: parsed.sha256,
    columns: table.columns,
    targetType,
    relationTypeKeys,
  });
  const compiledSha = compiledPlanSha256(plan);

  const acknowledged = (context.job.metadata.acknowledged_warnings ?? []).includes('ENCODING_NOT_UTF8');
  const encodingBlocked = parsed.warnings.includes('ENCODING_NOT_UTF8') && !acknowledged;

  const compiledRecord = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
    deps.db.imports.saveCompiledPlan(tx, {
      import_id: item.import_id,
      mapping_revision_id: context.mapping.id,
      compiler_version: plan.compiler_version,
      compiled_sha256: compiledSha,
      artifact_sha256: parsed.sha256,
      target_type_id: targetType.id,
      compiled_json: plan as unknown as CompiledPlan,
    }),
  );

  if (encodingBlocked) {
    const summary: ValidationSummary = {
      parsed: 0,
      valid: 0,
      quarantined: 0,
      skipped: 0,
      unresolved_relations: 0,
      warnings: ['ENCODING_NOT_UTF8'],
      warning_counts: { ENCODING_NOT_UTF8: 1 },
      errors: [
        {
          table_key: table.key,
          row_number: 0,
          error_code: 'ENCODING_NOT_UTF8',
          remediation: 'Confirm the file encoding to continue.',
        },
      ],
      unmapped_columns: plan.unmapped_columns,
    };
    const validationSha = sha256Hex(stableStringify({ compiled_sha256: compiledSha, summary }));
    await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
      await deps.db.imports.saveValidationRun(tx, {
        import_id: item.import_id,
        compiled_plan_id: compiledRecord.id,
        validation_sha256: validationSha,
        status: 'FAILED',
        summary,
      });
    });
    await transitionJob(deps, item, 'VALIDATING', 'VALIDATED');
    return;
  }

  const seenKeys = await existingKeySet(deps, item, plan);
  const counts = { parsed: 0, valid: 0, quarantined: 0, skipped: 0 };
  const warningCounts = new Map<string, number>();
  const rowErrors: RowError[] = [];
  let intentCount = 0;

  const bumpWarning = (code: string): void => {
    warningCounts.set(code, (warningCounts.get(code) ?? 0) + 1);
  };
  for (const code of parsed.warnings) {
    if (code !== 'FORMULA_LIKE_VALUE') bumpWarning(code);
  }

  const stagingChunk: StagingRowInput[] = [];
  let pendingIntents: Array<{ sourceRowKey: string; relations: ReturnType<typeof applyPlan>['relations'] }> = [];

  const flushChunk = async (): Promise<void> => {
    if (stagingChunk.length === 0) return;
    const intentsForChunk = pendingIntents;
    pendingIntents = [];
    await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
      const inserted = await deps.db.imports.insertStagingRows(tx, item.import_id, stagingChunk);
      const idByKey = new Map(inserted.map((row) => [row.source_row_key, row.id]));
      const intents: RelationIntentInput[] = [];
      for (const pending of intentsForChunk) {
        const stagingRowId = idByKey.get(pending.sourceRowKey);
        if (stagingRowId === undefined) continue;
        for (const rel of pending.relations) {
          intents.push({
            staging_row_id: stagingRowId,
            relation_type_key: rel.relation_type,
            target_type_key: rel.target_type,
            lookup_field: rel.lookup_field,
            lookup_value: rel.lookup_value,
            on_missing: rel.on_missing,
          });
        }
      }
      if (intents.length > 0) {
        await deps.db.imports.insertRelationIntents(tx, item.import_id, intents);
      }
    });
    intentCount += intentsForChunk.reduce((n, p) => n + p.relations.length, 0);
    stagingChunk.length = 0;
  };

  for await (const sourceRow of table.rows) {
    counts.parsed += 1;
    const applied = applyPlan(plan, sourceRow);
    for (const warning of applied.warnings) bumpWarning(warning);

    let status: StagingRowInput['status'] = applied.errors.length > 0 ? 'QUARANTINED' : 'VALID';
    const errors: RowError[] = applied.errors.map((e) => rowError(table.key, sourceRow.row_number, e));

    const keyString = keySetString(applied.key);
    if (status === 'VALID' && keyString !== null && seenKeys.has(keyString)) {
      const policy = plan.on_duplicate;
      if (policy === 'reject') {
        status = 'REJECTED';
        errors.push(
          rowError(table.key, sourceRow.row_number, {
            error_code: 'DUPLICATE_KEY',
            field: plan.key.join(','),
            remediation: 'This record duplicates an existing row key.',
          }),
        );
      } else if (policy === 'skip') {
        status = 'SKIPPED';
      } else {
        status = 'QUARANTINED';
        errors.push(
          rowError(table.key, sourceRow.row_number, {
            error_code: 'DUPLICATE_KEY',
            field: plan.key.join(','),
            remediation: 'This record duplicates an existing row key and needs review.',
          }),
        );
      }
    }
    if (status === 'VALID' && keyString !== null) seenKeys.add(keyString);

    if (status === 'VALID') counts.valid += 1;
    else if (status === 'QUARANTINED' || status === 'REJECTED') counts.quarantined += 1;
    else counts.skipped += 1;

    for (const error of errors) {
      if (rowErrors.length < 20) rowErrors.push(error);
    }

    const rowKey = sourceRowKey(parsed.sha256, table.key, sourceRow.row_number);
    stagingChunk.push({
      table_key: table.key,
      row_number: sourceRow.row_number,
      source_row_key: rowKey,
      payload: { source: sourceRow.values, data: applied.data },
      status,
      errors,
    });
    if (status === 'VALID' && applied.relations.length > 0) {
      pendingIntents.push({ sourceRowKey: rowKey, relations: applied.relations });
    }
    if (stagingChunk.length >= STAGING_CHUNK) await flushChunk();
  }
  await flushChunk();

  const warningList = [...warningCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const summary: ValidationSummary = {
    parsed: counts.parsed,
    valid: counts.valid,
    quarantined: counts.quarantined,
    skipped: counts.skipped,
    unresolved_relations: intentCount,
    warnings: warningList.map((w) => w.code),
    warning_counts: Object.fromEntries(warningList.map((w) => [w.code, w.count])),
    errors: rowErrors,
    unmapped_columns: plan.unmapped_columns,
  };
  const hasFindings =
    warningList.length > 0 ||
    counts.quarantined > 0 ||
    counts.skipped > 0 ||
    intentCount > 0;
  const status = hasFindings ? 'WARNINGS' : 'VALID';
  const validationSha = sha256Hex(stableStringify({ compiled_sha256: compiledSha, summary }));

  await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    await deps.db.imports.saveValidationRun(tx, {
      import_id: item.import_id,
      compiled_plan_id: compiledRecord.id,
      validation_sha256: validationSha,
      status,
      summary,
    });
  });
  await transitionJob(deps, item, 'VALIDATING', 'VALIDATED');
  if (status === 'VALID' || status === 'WARNINGS') {
    await transitionJob(deps, item, 'VALIDATED', 'AWAITING_APPROVAL');
  }
}

// ---------------------------------------------------------------- execute

function fieldSources(plan: CompiledPlan): Record<string, string> {
  const sources: Record<string, string> = {};
  for (const field of plan.fields) sources[field.target] = field.source;
  return sources;
}

async function runExecute(deps: WorkerDeps, item: QueueItem): Promise<void> {
  const loaded = await withJob(deps, item, async (tx, job) => {
    if (job === null || (job.state !== 'IMPORTING' && job.state !== 'RECONCILING')) return null;
    const run = await deps.db.imports.getLatestValidationRun(tx, item.import_id);
    if (run === null || (run.status !== 'VALID' && run.status !== 'WARNINGS')) return null;
    const record = await deps.db.imports.getCompiledPlan(tx, run.compiled_plan_id);
    if (record === null) return null;
    const mapping = await deps.db.imports.getCurrentMapping(tx, item.import_id);
    return { job, run, record, mapping };
  });
  if (loaded === null) return;
  if (loaded.mapping === null || loaded.mapping.ir_sha256 !== loaded.record.compiled_json.ir_sha256) {
    await failJob(deps, item, 'VERSION_CONFLICT', 'Mapping changed after validation');
    return;
  }

  const plan = loaded.record.compiled_json as CompiledPlanWithSchema;
  const sources = fieldSources(plan);
  // Batch numbers must survive retries: derive the next number from the rows
  // already IMPORTED (always a whole number of committed batches) instead of
  // restarting at 1 on every attempt.
  const importedBefore = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
    deps.db.imports.reconcile(tx, item.import_id),
  );
  let committedRows = 0;
  let collision = false;

  if (loaded.job.state === 'IMPORTING') {
    // One scan of existing keys for the whole run. A per-row lookup is a full
    // scan of the type each time (quadratic at 100k rows).
    const knownKeys = await existingKeySet(deps, item, plan);
    for (;;) {
      const step = await withJob(deps, item, async (tx, job) => {
        if (job === null) return { cancelled: false as const, rows: [] as StagingRow[] };
        if (job.state === 'CANCEL_REQUESTED') {
          await deps.db.imports.transition(tx, job.id, {
            from: 'CANCEL_REQUESTED',
            to: 'CANCELLED',
            expectedRevision: job.job_revision,
            actor: item.principal_id,
          });
          return { cancelled: true as const, rows: [] as StagingRow[] };
        }
        const rows = await deps.db.imports.listValidRows(tx, item.import_id, deps.batchSize);
        return { cancelled: false as const, rows };
      });
      if (step.cancelled) return;
      if (step.rows.length === 0) break;

      const batchNumber = Math.floor((importedBefore.imported + committedRows) / deps.batchSize) + 1;
      await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
        for (const staging of step.rows) {
          const existing = await deps.db.imports.findLineageObject(tx, staging.id);
          if (existing === null) {
            const data = (staging.payload as { data?: Record<string, unknown> }).data ?? {};
            if (claimKey(knownKeys, plan, data)) {
              collision = true;
              continue;
            }
            const object = await deps.db.objects.create(tx, {
              type_id: plan.target_type_id,
              data,
              source_ref: {
                import_id: item.import_id,
                artifact_sha256: plan.artifact_sha256,
                table_key: plan.table,
                row_number: staging.row_number,
                source_row_key: staging.source_row_key,
                mapping_revision_id: loaded.record.mapping_revision_id,
              },
            });
            await deps.db.imports.insertLineage(tx, {
              import_id: item.import_id,
              staging_row_id: staging.id,
              object_id: object.id,
              mapping_revision_id: loaded.record.mapping_revision_id,
              field_sources: sources,
            });
          }
          await deps.db.imports.markRowImported(tx, staging.id);
        }
        await deps.db.imports.setBatchState(tx, item.import_id, batchNumber, 'COMMITTED', step.rows.length);
      });
      committedRows += step.rows.length;
      if (collision) break;
      if (deps.hooks?.afterBatchCommit) {
        await deps.hooks.afterBatchCommit(item.import_id, batchNumber);
      }
    }

    // A concurrent-edit key collision stops the import here; remaining VALID
    // rows stay undisposed so reconciliation lands on NEEDS_REVIEW.
    await transitionJob(deps, item, 'IMPORTING', 'RECONCILING');
  }

  // Relation resolution and final reconciliation run for both fresh and
  // resumed executions.
  for (;;) {
    const intents = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
      deps.db.imports.listPendingRelationIntents(tx, item.import_id, INTENT_CHUNK),
    );
    if (intents.length === 0) break;
    for (const intent of intents) {
      await resolveIntent(deps, item, intent);
    }
  }

  const counts = await deps.db.uow.withTenant(tenantContext(item), async (tx) =>
    deps.db.imports.reconcile(tx, item.import_id),
  );
  const complete =
    counts.undisposed === 0 &&
    counts.parsed === counts.imported + counts.quarantined + counts.explicitly_skipped;
  await transitionJob(deps, item, 'RECONCILING', complete ? 'COMPLETE' : 'NEEDS_REVIEW');
}

// True when another object already holds this row's key. Otherwise records the
// key so later rows in this run collide with it.
function claimKey(known: Set<string>, plan: CompiledPlan, data: Record<string, unknown>): boolean {
  if (plan.key.length === 0) return false;
  const parts = plan.key.map((field) => {
    const value = data[field];
    return value === null || value === undefined ? '' : String(value);
  });
  if (parts.some((p) => p === '')) return false;
  const id = JSON.stringify(parts);
  if (known.has(id)) return true;
  known.add(id);
  return false;
}

async function resolveIntent(deps: WorkerDeps, item: QueueItem, intent: RelationIntent): Promise<void> {
  await deps.db.uow.withTenant(tenantContext(item), async (tx) => {
    const fail = async (status: 'QUARANTINED' | 'REJECTED', code: string) => {
      await deps.db.imports.resolveRelationIntent(tx, intent.id, { status, error_code: code });
    };

    const relationType = await deps.db.imports.getRelationTypeByKey(tx, intent.relation_type_key);
    if (relationType === null) {
      await fail(intent.on_missing === 'reject' ? 'REJECTED' : 'QUARANTINED', 'MISSING_RELATION_TARGET');
      return;
    }
    const published = await deps.db.objectTypes.list(tx, { status: 'published' });
    const targetType = published
      .filter((t) => t.key === intent.target_type_key)
      .sort((a, b) => b.version - a.version)[0];
    if (targetType === undefined) {
      await fail(intent.on_missing === 'reject' ? 'REJECTED' : 'QUARANTINED', 'MISSING_RELATION_TARGET');
      return;
    }
    const sourceObjectId = await deps.db.imports.findLineageObject(tx, intent.staging_row_id);
    if (sourceObjectId === null) {
      await fail(intent.on_missing === 'reject' ? 'REJECTED' : 'QUARANTINED', 'MISSING_RELATION_TARGET');
      return;
    }
    const filter: FilterAst = {
      op: 'and',
      clauses: [{ field: intent.lookup_field, cmp: 'eq', value: intent.lookup_value }],
    };
    const page = await deps.db.objects.list(tx, {
      type_id: targetType.id,
      filter,
      limit: 2,
    });
    if (page.items.length === 0) {
      await fail(intent.on_missing === 'reject' ? 'REJECTED' : 'QUARANTINED', 'MISSING_RELATION_TARGET');
      return;
    }
    if (page.items.length > 1) {
      await fail(intent.on_missing === 'reject' ? 'REJECTED' : 'QUARANTINED', 'AMBIGUOUS_RELATION_TARGET');
      return;
    }
    const relation = await deps.db.relations.create(tx, {
      relation_type_id: relationType.id,
      source_id: sourceObjectId,
      target_id: page.items[0]!.id,
    });
    await deps.db.imports.resolveRelationIntent(tx, intent.id, {
      status: 'RESOLVED',
      relation_id: relation.id,
    });
  });
}

// ---------------------------------------------------------------- cancel

async function runCancel(deps: WorkerDeps, item: QueueItem): Promise<void> {
  await withJob(deps, item, async (tx, job) => {
    if (job === null || job.state !== 'CANCEL_REQUESTED') return;
    await deps.db.imports.transition(tx, job.id, {
      from: 'CANCEL_REQUESTED',
      to: 'CANCELLED',
      expectedRevision: job.job_revision,
      actor: item.principal_id,
    });
  });
}

// ---------------------------------------------------------------- entry

async function runTask(deps: WorkerDeps, item: QueueItem): Promise<void> {
  switch (item.task as ImportTask) {
    case 'profile':
      return runProfile(deps, item);
    case 'validate':
      return runValidate(deps, item);
    case 'execute':
      return runExecute(deps, item);
    case 'cancel':
      return runCancel(deps, item);
    default:
      throw new DomainError('VALIDATION_ERROR', `Unknown import task ${String(item.task)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  if (error instanceof ImportError) return error.code;
  if (error instanceof DomainError) return error.code;
  return 'VALIDATION_ERROR';
}

export function createWorker(deps: WorkerDeps): Worker {
  async function runOnce(): Promise<boolean> {
    const item = await deps.db.queue.claim(LEASE_SECONDS);
    if (item === null) return false;
    const emit = (event: WorkerStepEvent): void => deps.onEvent?.(event);
    emit({
      level: 'info',
      msg: 'claimed queue item',
      import_id: item.import_id,
      tenant_id: item.tenant_id,
      task: item.task,
      correlation_id: item.correlation_id,
    });
    try {
      await runTask(deps, item);
      await deps.db.queue.complete(item.import_id, item.task);
      emit({
        level: 'info',
        msg: 'queue item completed',
        import_id: item.import_id,
        tenant_id: item.tenant_id,
        task: item.task,
        correlation_id: item.correlation_id,
      });
    } catch (error) {
      const fatal = error instanceof ImportError || error instanceof DomainError;
      emit({
        level: fatal ? 'error' : 'warn',
        msg: fatal ? 'queue item failed' : 'queue item will retry',
        import_id: item.import_id,
        tenant_id: item.tenant_id,
        task: item.task,
        correlation_id: item.correlation_id,
      });
      if (fatal || item.attempts >= MAX_ATTEMPTS) {
        await failJob(deps, item, errorCode(error), errorMessage(error));
        await deps.db.queue.complete(item.import_id, item.task).catch(() => undefined);
      } else {
        await deps.db.queue.retryLater(item.import_id, 5 * item.attempts, errorMessage(error));
      }
    }
    return true;
  }

  async function runLoop(signal: AbortSignal, pollMs = 1000): Promise<void> {
    while (!signal.aborted) {
      const ran = await runOnce();
      if (!ran) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    }
  }

  return { runOnce, runLoop };
}
