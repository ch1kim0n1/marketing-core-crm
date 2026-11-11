import {
  DomainError,
  type ImportJob,
  type MappingIr,
  type SetupItem,
  type SetupRun,
  type SetupRunState,
  type TenantContext,
  type TenantTx,
  type ValidationRunRecord,
} from '@bc/contracts';
import { STARTER_PLAYBOOKS } from '@bc/domain/playbooks';

import { scoreReadiness, summaryForMetric } from '../diagnostics/score.ts';
import {
  approveImport,
  cancelImport,
  rollbackImport,
  saveMappingRevision,
  startExecution,
  startValidation,
  type ImportActor,
} from '../import-actions.ts';
import { setupConfigOf, effectiveCapabilities, type ApiDeps } from '../routes.ts';
import { isPlainObject } from '../validate.ts';

// M11d setup orchestrator (contract v16 section 3). advanceSetupRun looks at
// each item once and moves the import pipeline forward only where the fixed
// rules allow; everything else becomes needs_review with a plain reason. The
// same import-actions the HTTP routes call are used here, so setup can never
// diverge from the human path.

const MAX_REASONS = 5;
const MAX_REASON_CHARS = 200;
const PERMISSION_REASON = 'Your account can no longer approve imports here.';
const NEEDS_REVIEW_24H_MS = 24 * 60 * 60 * 1000;
const TICK_CLAIM_LIMIT = 5;
const TICK_LOCK_SECS = 60;
const TICK_RETRY_SECS = 30;

// Starter playbooks suggested from the weakest readiness metrics (contract
// section 3). data-import-review is added separately when an import finished.
const METRIC_PLAYBOOK: Readonly<Record<string, string>> = {
  contacts_with_email: 'missing-contact-details',
  emails_valid: 'missing-contact-details',
  duplicate_emails: 'duplicate-contact-cleanup',
  contacts_with_company: 'link-contact-to-company',
  deals_with_contact: 'link-contact-to-company',
  stale_open_deals: 'stale-deal-revive',
  deals_have_amount: 'stale-deal-revive',
  deals_have_close_date: 'stale-deal-revive',
};

const SUGGESTION_LEVEL_MAX = 3;
const MAX_SUGGESTIONS = 5;

function reason(text: string): string {
  return text.length > MAX_REASON_CHARS ? text.slice(0, MAX_REASON_CHARS) : text;
}

function needsReview(reasons: readonly string[]): {
  status: 'needs_review';
  reasons: string[];
  records: null;
} {
  return {
    status: 'needs_review',
    reasons: reasons.slice(0, MAX_REASONS).map(reason),
    records: null,
  };
}

function working(): { status: 'working'; reasons: string[]; records: number | null } {
  return { status: 'working', reasons: [], records: null };
}

interface ActorCaps {
  readonly can: (capability: string) => boolean;
}

function actorCaps(deps: ApiDeps, tx: TenantTx, ctx: TenantContext): ActorCaps {
  const caps = effectiveCapabilities(tx, ctx) as ReadonlySet<string>;
  return {
    can: (capability: string) => caps.has('*') || caps.has(capability),
  };
}

function importActor(ctx: TenantContext): ImportActor {
  return { principalId: ctx.principalId, requestId: ctx.requestId };
}

// --- mapping proposal evaluation --------------------------------------------

interface ProfileTable {
  readonly key: string;
  readonly columns: ReadonlyArray<{ name: string }>;
  readonly detected_source?: unknown;
}

function profileTables(profile: unknown): ProfileTable[] {
  if (!isPlainObject(profile)) return [];
  const tables = profile.tables;
  if (!Array.isArray(tables)) return [];
  const out: ProfileTable[] = [];
  for (const table of tables) {
    if (!isPlainObject(table) || typeof table.key !== 'string') continue;
    const columns = Array.isArray(table.columns)
      ? table.columns
          .filter(
            (column): column is { name: string } =>
              isPlainObject(column) && typeof column.name === 'string',
          )
          .map((column) => ({ name: column.name }))
      : [];
    out.push({
      key: table.key,
      columns,
      ...(table.detected_source !== undefined ? { detected_source: table.detected_source } : {}),
    });
  }
  return out;
}

function suggestedMappings(profile: unknown): MappingIr[] {
  if (!isPlainObject(profile) || !Array.isArray(profile.suggested_mappings)) return [];
  return profile.suggested_mappings.filter((item): item is MappingIr => isPlainObject(item));
}

const SYNONYMS: Readonly<Record<string, string>> = {
  fullname: 'name',
  emailaddress: 'email',
  id: 'externalid',
  stage: 'lifecyclestage',
};

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Confidence of one suggested field for a name-matched (non preset) table.
// The proposal only contains exact, synonym or company id matches; anything
// weaker never reaches this function.
function fieldConfidence(source: string, target: string, typeKey: string): number {
  const sourceNorm = normalizeName(source);
  const targetNorm = normalizeName(target);
  if (sourceNorm === targetNorm) return 1;
  if (typeKey === 'company' && sourceNorm === 'companyid' && targetNorm === 'externalid')
    return 0.9;
  if (SYNONYMS[sourceNorm] === targetNorm) return 0.9;
  return 0.5;
}

// Source columns the IR actually uses: direct field sources, concat parts,
// the decimal currency column and relationship lookup sources.
function usedColumns(ir: MappingIr): Set<string> {
  const used = new Set<string>();
  for (const field of ir.fields) {
    used.add(field.source);
    if (field.transform === 'concat' && isPlainObject(field.args)) {
      const sources = field.args.sources;
      if (Array.isArray(sources)) {
        for (const source of sources) if (typeof source === 'string') used.add(source);
      }
    }
    const currency = field.args?.currency_field;
    if (typeof currency === 'string') used.add(currency);
  }
  for (const relation of ir.relationships) {
    used.add(relation.source_field);
  }
  return used;
}

interface MappingVerdict {
  readonly eligible: boolean;
  readonly reasons: string[];
  readonly ir: MappingIr | null;
  /** Source columns no field was matched to. They do not block an import; they are shown as notes. */
  readonly leftOut?: string[];
}

// Decides whether the worker's deterministic proposal may be applied without
// a person. Reasons are plain sentences; cell values are never included.
async function evaluateProposal(
  deps: ApiDeps,
  tx: TenantTx,
  job: ImportJob,
  minConfidence: number,
): Promise<MappingVerdict> {
  const profile = job.metadata.profile;
  const tables = profileTables(profile);
  const suggestions = suggestedMappings(profile);
  if (tables.length === 0) {
    return { eligible: false, reasons: ['The import profile is not ready yet.'], ir: null };
  }
  // One mapping revision covers one table; a multi table file always needs a
  // person so no sheet is silently skipped.
  if (tables.length > 1) {
    return {
      eligible: false,
      reasons: [
        `This file has ${tables.length} tables. Map each one yourself so nothing is missed.`,
      ],
      ir: null,
    };
  }
  const table = tables[0] as ProfileTable;
  const ir = suggestions.find((candidate) => candidate.source?.table === table.key) ?? null;
  if (ir === null) {
    return { eligible: false, reasons: [`Table '${table.key}': no mapping suggestion.`], ir: null };
  }

  const reasons: string[] = [];
  const targetType = await deps.objectTypes.getPublished(
    tx,
    ir.target_type,
    ir.target_type_version,
  );
  if (targetType === null) {
    reasons.push(`Table '${table.key}': the target type is not available.`);
    return { eligible: false, reasons, ir };
  }

  const required = Array.isArray(targetType.schema_json.required)
    ? (targetType.schema_json.required as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : [];
  const mappedTargets = new Set(ir.fields.map((field) => field.target));
  for (const field of required) {
    if (!mappedTargets.has(field)) {
      reasons.push(`Table '${table.key}': the required field '${field}' is not matched.`);
    }
  }

  const preset = table.detected_source !== undefined;
  const leftOut: string[] = [];
  if (!preset) {
    const used = usedColumns(ir);
    for (const column of table.columns) {
      if (!used.has(column.name)) {
        leftOut.push(column.name);
        continue;
      }
      const field = ir.fields.find((candidate) => candidate.source === column.name);
      if (
        field !== undefined &&
        fieldConfidence(field.source, field.target, ir.target_type) < minConfidence
      ) {
        reasons.push(
          `Table '${table.key}': column '${column.name}' could not be matched with enough confidence.`,
        );
      }
    }
    // A proposal that matches fewer than half of the columns is a poor reading of the file, not just a spare
    // column: a person should look at it. A single unmatched column (an id, a note) does not stop the import.
    if (table.columns.length > 0 && leftOut.length * 2 > table.columns.length) {
      reasons.push(
        `Table '${table.key}': most columns could not be matched (${leftOut.length} of ${table.columns.length}).`,
      );
    }
  }
  return { eligible: reasons.length === 0, reasons, ir, leftOut };
}

// --- per item evaluation -----------------------------------------------------

interface ItemEval {
  readonly status: SetupItem['status'];
  readonly reasons: string[];
  readonly records: number | null;
  /** Replaces the item's notes when present; otherwise the previous notes stay. */
  readonly notes?: string[];
}

function shortImportError(job: ImportJob): string {
  const error = job.metadata.error;
  if (error !== undefined && typeof error.code === 'string' && error.code.length > 0) {
    return reason(error.code.toLowerCase().replace(/_/g, ' '));
  }
  return 'The import failed.';
}

function validationErrorReasons(run: ValidationRunRecord): string[] {
  const fileErrors = run.summary.errors.filter((error) => error.row_number === 0);
  const rowCounts = new Map<string, number>();
  for (const error of run.summary.errors) {
    if (error.row_number === 0) continue;
    rowCounts.set(error.error_code, (rowCounts.get(error.error_code) ?? 0) + 1);
  }
  const reasons: string[] = [];
  if (fileErrors.length > 0) {
    reasons.push(
      `The file could not be checked: ${fileErrors[0]?.error_code.toLowerCase().replace(/_/g, ' ') ?? 'unknown error'}.`,
    );
  }
  const sorted = [...rowCounts.entries()].sort((a, b) => b[1] - a[1]);
  for (const [code, count] of sorted) {
    reasons.push(
      `${count} ${count === 1 ? 'row' : 'rows'}: ${code.toLowerCase().replace(/_/g, ' ')}`,
    );
  }
  return reasons.length > 0
    ? reasons
    : ['The import could not be checked. Look at it before importing.'];
}

// Applies at most the contract's allowed automatic step for the job's state.
// Returns the item's new status; throws DomainError for unexpected failures
// so the whole pass retries instead of half saving.
async function evaluateItem(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  run: SetupRun,
  item: SetupItem,
  job: ImportJob,
  actions: boolean,
): Promise<ItemEval> {
  const actor = actorCaps(deps, tx, ctx);
  const config = setupConfigOf(deps);

  switch (job.state) {
    case 'COMPLETE': {
      const counts = await deps.imports.reconcile(tx, job.id);
      return { status: 'complete', reasons: [], records: counts.imported };
    }
    case 'FAILED':
    case 'CANCELLED':
      return { status: 'failed', reasons: [shortImportError(job)], records: null };
    case 'NEEDS_REVIEW':
      return needsReview(['Some rows were set aside. Review them.']);
    case 'MAPPING_PROPOSED': {
      if (!actions) return { status: item.status, reasons: item.reasons, records: item.records };
      const verdict = await evaluateProposal(deps, tx, job, config.minConfidence);
      if (!verdict.eligible || verdict.ir === null) {
        return needsReview(verdict.reasons);
      }
      if (!actor.can('import:create')) {
        return needsReview([PERMISSION_REASON]);
      }
      const validated = deps.mapping.validateMappingIr(verdict.ir);
      if (!validated.ok) {
        return needsReview(['The suggested mapping is not valid. Map it yourself.']);
      }
      const existing = await deps.imports.getCurrentMapping(tx, job.id);
      if (existing !== null && existing.created_by !== run.created_by) {
        return needsReview(['Someone changed the mapping. Finish this import yourself.']);
      }
      await saveMappingRevision(deps, tx, importActor(ctx), job.id, {
        mapping_ir: verdict.ir,
        expected_revision: job.job_revision,
      });
      const afterMapping = await deps.imports.getJob(tx, job.id);
      if (afterMapping === null) return needsReview(['The import could not be found.']);
      await startValidation(deps, tx, importActor(ctx), job.id, {
        expected_revision: afterMapping.job_revision,
      });
      await deps.setup?.recordAuto(tx, run.id, 'auto_mapped', 1);
      const left = verdict.leftOut ?? [];
      return {
        ...working(),
        notes: left.length === 0 ? [] : [reason(`Left out, no matching field: ${left.slice(0, 8).join(', ')}${left.length > 8 ? ' and more' : ''}.`)],
      };
    }
    case 'REVIEW_REQUIRED': {
      if (!actions) return { status: item.status, reasons: item.reasons, records: item.records };
      const mapping = await deps.imports.getCurrentMapping(tx, job.id);
      if (mapping === null) return needsReview(['The mapping is missing. Map it yourself.']);
      if (mapping.created_by !== run.created_by) {
        return needsReview(['Someone changed the mapping. Finish this import yourself.']);
      }
      if (!actor.can('import:create')) {
        return needsReview([PERMISSION_REASON]);
      }
      await startValidation(deps, tx, importActor(ctx), job.id, {
        expected_revision: job.job_revision,
      });
      return working();
    }
    case 'VALIDATED':
    case 'AWAITING_APPROVAL': {
      if (!actions) return { status: item.status, reasons: item.reasons, records: item.records };
      const mapping = await deps.imports.getCurrentMapping(tx, job.id);
      if (mapping === null) return needsReview(['The mapping is missing. Map it yourself.']);
      if (mapping.created_by !== run.created_by) {
        return needsReview(['Someone changed the mapping. Finish this import yourself.']);
      }
      const latestRun = await deps.imports.getLatestValidationRun(tx, job.id);
      if (latestRun === null) {
        return needsReview(['Validation is missing. Run the checks again.']);
      }
      if (latestRun.status === 'FAILED') {
        return needsReview(validationErrorReasons(latestRun));
      }
      const summary = latestRun.summary;
      const fileError = summary.errors.some((error) => error.row_number === 0);
      const badRows = summary.quarantined;
      const withinPercent = badRows * 100 <= config.maxInvalidPercent * summary.parsed;
      const withinRows = badRows <= config.maxInvalidRows;
      if (fileError || !withinPercent || !withinRows) {
        return needsReview([
          `${badRows} of ${summary.parsed} rows have problems. Look at them before importing.`,
        ]);
      }
      if (!actor.can('import:approve') || !actor.can('import:execute')) {
        return needsReview([PERMISSION_REASON]);
      }
      // VALIDATED only becomes AWAITING_APPROVAL through the normal transition;
      // the approve action itself requires that state.
      if (job.state === 'VALIDATED') {
        await deps.imports.transition(tx, job.id, {
          from: 'VALIDATED',
          to: 'AWAITING_APPROVAL',
          expectedRevision: job.job_revision,
          actor: ctx.principalId,
        });
      }
      const approval = await approveImport(deps, tx, importActor(ctx), job.id, {
        mapping_hash: mapping.ir_sha256,
        validation_hash: latestRun.validation_sha256,
      });
      await startExecution(deps, tx, importActor(ctx), job.id, {
        approval_token: approval.approval_token,
      });
      await deps.setup?.recordAuto(tx, run.id, 'auto_approved', 1);
      return working();
    }
    default:
      // CREATED, UPLOADING, UPLOADED, SCANNING, PROFILED, VALIDATING,
      // APPROVED, IMPORTING, RECONCILING, CANCEL_REQUESTED: still moving.
      return working();
  }
}

function runStateFor(items: readonly SetupItem[]): SetupRunState {
  if (items.some((item) => item.status === 'working')) return 'RUNNING';
  if (items.some((item) => item.status === 'needs_review')) return 'NEEDS_REVIEW';
  if (items.every((item) => item.status === 'failed')) return 'FAILED';
  return 'DONE';
}

// Records created per object type key, summed over complete imports. The
// mapping revision names the target type the import wrote.
async function summaryFor(
  deps: ApiDeps,
  tx: TenantTx,
  items: readonly SetupItem[],
): Promise<SetupRun['summary']> {
  const complete = items.filter((item) => item.status === 'complete');
  if (complete.length === 0) return null;
  const recordsByType: Record<string, number> = {};
  for (const item of complete) {
    const mapping = await deps.imports.getCurrentMapping(tx, item.import_id);
    if (mapping === null) continue;
    const key = mapping.ir_json.target_type;
    recordsByType[key] = (recordsByType[key] ?? 0) + (item.records ?? 0);
  }
  return {
    records_by_type: recordsByType,
    imports_complete: complete.length,
    imports_total: items.length,
  };
}

export interface AdvanceOptions {
  /** False for the GET refresh pass: terminal states still sync, no import actions run. */
  readonly actions?: boolean;
}

// One pass over every item. Saves the run and returns the stored record.
export async function advanceSetupRun(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  run: SetupRun,
  options: AdvanceOptions = {},
): Promise<SetupRun> {
  // An undone run is history: the imports are still COMPLETE (rolled back, not deleted), so re-reading them
  // would wrongly turn the run back into DONE.
  if (run.state === 'UNDONE') return run;
  const actions = options.actions !== false;
  const items: SetupItem[] = [];
  for (const item of run.items) {
    const job = await deps.imports.getJob(tx, item.import_id);
    if (job === null) {
      items.push({ ...item, status: 'failed', reasons: ['Import not found.'], records: null, notes: item.notes ?? [] });
      continue;
    }
    const evalResult = await evaluateItem(deps, tx, ctx, run, item, job, actions);
    items.push({
      ...item,
      status: evalResult.status,
      reasons: evalResult.reasons,
      records: evalResult.records,
      notes: evalResult.notes ?? item.notes ?? [],
    });
  }

  const state = runStateFor(items);
  const summary =
    state === 'DONE' || state === 'NEEDS_REVIEW' ? await summaryFor(deps, tx, items) : null;
  const setup = deps.setup;
  if (setup === undefined) throw new DomainError('NOT_CONFIGURED', 'Setup storage is unavailable');
  const saved = await setup.save(tx, run.id, { state, items, summary });

  // First time the run lands on a reviewable or finished state, install the
  // starter playbooks once so suggestions have something to point at. The
  // repository call is idempotent; only an admin principal triggers it.
  // Any pass may install them (a status read can be the first to see the run finish); the call is idempotent
  // and only someone who may manage the workspace triggers it.
  if (
    deps.playbooks !== undefined &&
    (state === 'DONE' || state === 'NEEDS_REVIEW') &&
    items.some((item) => item.status === 'complete') &&
    actorCaps(deps, tx, ctx).can('workspace:admin')
  ) {
    await deps.playbooks.installStarters(
      tx,
      STARTER_PLAYBOOKS.map((starter) => ({
        ...starter,
        steps: starter.steps.map((step) => ({ ...step })),
      })),
    );
  }
  return saved;
}

// --- queue worker ------------------------------------------------------------

// Polls worker_private.setup_queue, advances each claimed run inside its own
// tenant transaction as the queued principal, then done()s finished runs or
// retry()s the rest. Safe across replicas because of the claim lock.
export async function runSetupTick(deps: ApiDeps): Promise<void> {
  if (deps.setup === undefined || deps.setupQueue === undefined) return;
  const claims = await deps.setupQueue.claim(TICK_CLAIM_LIMIT, TICK_LOCK_SECS);
  for (const claim of claims) {
    let outcome: 'done' | 'retry' | 'skip';
    try {
      outcome = await deps.uow.withTenant(
        {
          tenantId: claim.tenant_id,
          principalId: claim.principal_id,
          requestId: `setup-${claim.run_id}`,
          capabilities: new Set(),
        },
        async (tx) => {
          const setup = deps.setup as NonNullable<ApiDeps['setup']>;
          const run = await setup.get(tx, claim.run_id);
          if (run === null) return 'done' as const;
          // Grants for the queued principal: production transactions carry
          // them on the tx; the memory store resolves them from the member
          // directory, so look the member up when it is available.
          let ctx: TenantContext = {
            tenantId: claim.tenant_id,
            principalId: claim.principal_id,
            requestId: `setup-${claim.run_id}`,
            capabilities: new Set(),
          };
          if (deps.access !== undefined) {
            const members = await deps.access.listMembers(tx);
            const member = members.find((row) => row.principal_id === claim.principal_id);
            if (member !== undefined) {
              ctx = {
                ...ctx,
                capabilities: new Set(
                  member.capabilities,
                ) as unknown as TenantContext['capabilities'],
              };
            }
          }
          const saved = await advanceSetupRun(deps, tx, ctx, run);
          if (saved.state === 'RUNNING') return 'retry' as const;
          if (saved.state === 'NEEDS_REVIEW') {
            const age = Date.now() - Date.parse(saved.created_at);
            return age < NEEDS_REVIEW_24H_MS ? ('retry' as const) : ('done' as const);
          }
          return 'done' as const;
        },
      );
    } catch {
      outcome = 'retry';
    }
    if (outcome === 'retry') {
      await deps.setupQueue.retry(claim.run_id, TICK_RETRY_SECS);
    } else if (outcome === 'done') {
      await deps.setupQueue.done(claim.run_id);
    }
  }
}

// --- undo --------------------------------------------------------------------

// Rolls back every complete import with the normal recovery path, cancels
// imports still working, then marks the run undone. Caller checks state.
export async function undoSetupRun(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  run: SetupRun,
): Promise<SetupRun> {
  const actor = importActor(ctx);
  for (const item of run.items) {
    const job = await deps.imports.getJob(tx, item.import_id);
    if (job === null) continue;
    if (item.status === 'complete') {
      const counts = await deps.imports.reconcile(tx, job.id);
      if (counts.imported === 0) continue;
      try {
        await rollbackImport(deps, tx, actor, job.id);
      } catch (error) {
        if (error instanceof DomainError) continue;
        throw error;
      }
    } else if (item.status === 'working' || item.status === 'needs_review') {
      // Still in flight: cancel through the normal path. Terminal or already
      // cancelled jobs are left alone.
      if (job.state === 'FAILED' || job.state === 'CANCELLED' || job.state === 'COMPLETE') continue;
      try {
        await cancelImport(deps, tx, actor, job.id, { expected_revision: job.job_revision });
      } catch (error) {
        if (error instanceof DomainError) continue;
        throw error;
      }
    }
  }
  const setup = deps.setup;
  if (setup === undefined) throw new DomainError('NOT_CONFIGURED', 'Setup storage is unavailable');
  return setup.markUndone(tx, run.id);
}

// --- read model ---------------------------------------------------------------

export interface SetupRunView extends SetupRun {
  readonly readiness: { overall_level: number | null; overall_label: string } | null;
  readonly suggestions: Array<{ playbook_key: string; title: string; reason: string }>;
}

// Readiness and suggestions are computed on read, never stored. Both appear
// once at least one import of the run is complete.
export async function setupRunView(
  deps: ApiDeps,
  tx: TenantTx,
  run: SetupRun,
): Promise<SetupRunView> {
  const complete = run.items.filter((item) => item.status === 'complete').length;
  if (complete === 0 || deps.diagnostics === undefined || deps.playbooks === undefined) {
    return { ...run, readiness: null, suggestions: [] };
  }
  const now = deps.now?.() ?? new Date();
  const raw = await deps.diagnostics.collect(tx, now);
  const scored = scoreReadiness(raw);

  const installed = (await deps.playbooks.list(tx, {})).filter(
    (playbook) => playbook.source === 'starter' && !playbook.archived,
  );
  const byKey = new Map(installed.map((playbook) => [playbook.key, playbook]));

  const suggestions: SetupRunView['suggestions'] = [];
  const review = byKey.get('data-import-review');
  if (review !== undefined) {
    suggestions.push({
      playbook_key: review.key,
      title: review.title,
      reason: 'Look over what the setup brought in.',
    });
  }
  for (const area of scored.areas) {
    for (const metric of area.metrics) {
      if (suggestions.length >= MAX_SUGGESTIONS) break;
      if (metric.level === null || metric.level > SUGGESTION_LEVEL_MAX) continue;
      const key = METRIC_PLAYBOOK[metric.key];
      if (key === undefined) continue;
      const playbook = byKey.get(key);
      if (playbook === undefined || suggestions.some((item) => item.playbook_key === key)) continue;
      suggestions.push({
        playbook_key: key,
        title: playbook.title,
        reason: summaryForMetric(metric),
      });
    }
    if (suggestions.length >= MAX_SUGGESTIONS) break;
  }

  return {
    ...run,
    readiness: { overall_level: scored.overall_level, overall_label: scored.overall_label },
    suggestions: suggestions.slice(0, MAX_SUGGESTIONS),
  };
}
