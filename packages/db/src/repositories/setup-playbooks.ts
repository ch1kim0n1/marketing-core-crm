import type { Pool, PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type {
  Page,
  PlaybookRecord,
  PlaybookRepository,
  PlaybookRunRecord,
  PlaybookRunStep,
  PlaybookStepDef,
  SetupItem,
  SetupQueue,
  SetupRepository,
  SetupRun,
  SetupRunState,
} from '@bc/contracts';

import { decodeCursor, encodeCursor } from '../cursor.ts';
import { appendAudit, asScopedTx, pgErrorCode } from '../tx.ts';

// M11d one-click setup runs and playbooks (CONTRACTS section 2). A setup run
// groups the imports of one "Set up my CRM" click; the API orchestrator drives
// each import through the normal pipeline and this repository only stores the
// run, its items and the worker queue row. A playbook is a reusable checklist
// on one record; a run keeps a snapshot of the steps so later edits do not
// change work that already started.

const MAX_SETUP_ITEMS = 10;
const MAX_SETUP_LIST = 20;
const MAX_RUN_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_STEP_TITLE_LENGTH = 140;
const MAX_STEP_DETAIL_LENGTH = 300;
const MAX_STEP_COUNT = 20;
const MAX_LABEL_LENGTH = 500;
const MAX_REASONS = 5;
const MAX_REASON_LENGTH = 200;
const PLAYBOOK_KEY_PATTERN = /^[a-z][a-z0-9-]{1,59}$/;

const SETUP_SOURCES: ReadonlySet<string> = new Set(['file', 'hubspot', 'pipedrive']);
const SETUP_ITEM_STATUSES: ReadonlySet<string> = new Set([
  'working',
  'needs_review',
  'complete',
  'failed',
  'undone',
]);
const SETUP_RUN_STATES: ReadonlySet<string> = new Set([
  'RUNNING',
  'NEEDS_REVIEW',
  'DONE',
  'FAILED',
  'UNDONE',
]);
const PLAYBOOK_RUN_STATES: ReadonlySet<string> = new Set(['OPEN', 'DONE', 'CANCELLED']);
const APPLIES_TO_VALUES: ReadonlySet<string> = new Set([
  'contact',
  'company',
  'deal',
  'campaign',
]);

// A setup run may only take imports the orchestrator can still drive: the
// states from CREATED up to AWAITING_APPROVAL. Anything approved, importing
// or finished is refused so a run never fights an import already in flight.
const SETUP_IMPORT_STATES: ReadonlySet<string> = new Set([
  'CREATED',
  'UPLOADING',
  'UPLOADED',
  'SCANNING',
  'PROFILED',
  'MAPPING_PROPOSED',
  'REVIEW_REQUIRED',
  'VALIDATING',
  'VALIDATED',
  'AWAITING_APPROVAL',
]);

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

// ---------------------------------------------------------------- setup runs

interface SetupRunRow {
  id: string;
  state: SetupRunState;
  created_by: string;
  created_at: Date | string;
  finished_at: Date | string | null;
  undone_at: Date | string | null;
  items: unknown;
  summary: unknown;
}

const SETUP_COLUMNS = 'id, state, created_by, created_at, finished_at, undone_at, items, summary';

function toSetupRun(row: SetupRunRow): SetupRun {
  return {
    id: row.id,
    state: row.state,
    created_by: row.created_by,
    created_at: iso(row.created_at),
    finished_at: isoOrNull(row.finished_at),
    undone_at: isoOrNull(row.undone_at),
    items: Array.isArray(row.items) ? (row.items as SetupItem[]) : [],
    summary:
      row.summary !== null && typeof row.summary === 'object' && !Array.isArray(row.summary)
        ? (row.summary as SetupRun['summary'])
        : null,
  };
}

function requireCreateItems(
  items: Array<{ import_id: string; label: string; source: SetupItem['source'] }>,
): void {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_SETUP_ITEMS) {
    throw new DomainError('VALIDATION_ERROR', 'A setup run needs 1 to 10 imports');
  }
  for (const item of items) {
    if (typeof item.import_id !== 'string' || item.import_id.length === 0) {
      throw new DomainError('VALIDATION_ERROR', 'Every setup item needs an import id');
    }
    if (
      typeof item.label !== 'string' ||
      item.label.length === 0 ||
      item.label.length > MAX_LABEL_LENGTH
    ) {
      throw new DomainError('VALIDATION_ERROR', 'Every setup item needs a label of 500 characters or fewer');
    }
    if (!SETUP_SOURCES.has(item.source)) {
      throw new DomainError('VALIDATION_ERROR', 'A setup item source must be file, hubspot or pipedrive');
    }
  }
}

function requireSetupItems(items: SetupItem[]): void {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_SETUP_ITEMS) {
    throw new DomainError('VALIDATION_ERROR', 'A setup run needs 1 to 10 items');
  }
  for (const item of items) {
    if (item === null || typeof item !== 'object') {
      throw new DomainError('VALIDATION_ERROR', 'Every setup item must be an object');
    }
    if (typeof item.import_id !== 'string' || item.import_id.length === 0) {
      throw new DomainError('VALIDATION_ERROR', 'Every setup item needs an import id');
    }
    if (
      typeof item.label !== 'string' ||
      item.label.length === 0 ||
      item.label.length > MAX_LABEL_LENGTH
    ) {
      throw new DomainError('VALIDATION_ERROR', 'Every setup item needs a label of 500 characters or fewer');
    }
    if (!SETUP_SOURCES.has(item.source)) {
      throw new DomainError('VALIDATION_ERROR', 'A setup item source must be file, hubspot or pipedrive');
    }
    if (!SETUP_ITEM_STATUSES.has(item.status)) {
      throw new DomainError('VALIDATION_ERROR', 'Unknown setup item status');
    }
    if (
      !Array.isArray(item.reasons) ||
      item.reasons.length > MAX_REASONS ||
      item.reasons.some((reason) => typeof reason !== 'string' || reason.length > MAX_REASON_LENGTH)
    ) {
      throw new DomainError('VALIDATION_ERROR', 'A setup item holds at most 5 reasons of 200 characters or fewer');
    }
    if (
      !Array.isArray(item.notes) ||
      item.notes.length > MAX_REASONS ||
      item.notes.some((note) => typeof note !== 'string' || note.length > MAX_REASON_LENGTH)
    ) {
      throw new DomainError('VALIDATION_ERROR', 'A setup item holds at most 5 notes of 200 characters or fewer');
    }
    if (item.records !== null && (!Number.isInteger(item.records) || item.records < 0)) {
      throw new DomainError('VALIDATION_ERROR', 'A setup item record count must be a non-negative integer or null');
    }
  }
}

function requireSetupSummary(summary: SetupRun['summary']): void {
  if (summary === null || summary === undefined) return;
  if (typeof summary !== 'object' || Array.isArray(summary)) {
    throw new DomainError('VALIDATION_ERROR', 'A setup summary must be an object or null');
  }
  const candidate = summary as Record<string, unknown>;
  const byType = candidate['records_by_type'];
  if (byType === null || typeof byType !== 'object' || Array.isArray(byType)) {
    throw new DomainError('VALIDATION_ERROR', 'A setup summary needs a records_by_type object');
  }
  for (const value of Object.values(byType)) {
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw new DomainError('VALIDATION_ERROR', 'A setup summary record count must be a non-negative integer');
    }
  }
  if (
    !Number.isInteger(candidate['imports_complete']) ||
    !Number.isInteger(candidate['imports_total']) ||
    (candidate['imports_complete'] as number) < 0 ||
    (candidate['imports_total'] as number) < 0
  ) {
    throw new DomainError('VALIDATION_ERROR', 'A setup summary needs import counts');
  }
}

export function createSetupRepository(): SetupRepository {
  return {
    async create(tx, items) {
      const scoped = asScopedTx(tx);
      requireCreateItems(items);
      const client = scoped.client;
      const importIds = items.map((item) => item.import_id);
      // RLS hides other tenants' jobs, so a missing row is a foreign or
      // unknown import and answers NOT_FOUND like the contract says.
      const { rows: jobs } = await client.query<{ id: string; state: string }>(
        'SELECT id, state FROM public.import_jobs WHERE id = ANY($1::uuid[])',
        [importIds],
      );
      const stateById = new Map(jobs.map((job) => [job.id, job.state]));
      for (const item of items) {
        const state = stateById.get(item.import_id);
        if (state === undefined) {
          throw new DomainError('NOT_FOUND', 'Import not found');
        }
        if (!SETUP_IMPORT_STATES.has(state)) {
          throw new DomainError('CONFLICT', 'This import can no longer be set up');
        }
      }
      const runItems: SetupItem[] = items.map((item) => ({
        import_id: item.import_id,
        label: item.label,
        source: item.source,
        status: 'working',
        reasons: [],
        records: null,
        notes: [],
      }));
      const { rows } = await client.query<SetupRunRow>(
        `INSERT INTO public.setup_runs (tenant_id, created_by, state, items)
         VALUES ($1, $2, 'RUNNING', $3::jsonb)
         RETURNING ${SETUP_COLUMNS}`,
        [scoped.tenantId, scoped.principalId, JSON.stringify(runItems)],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Setup run insert returned no row');
      try {
        // One import joins at most one run ever; the primary key is the
        // backstop and a violation rolls back the run and queue row with it.
        await client.query(
          `INSERT INTO public.setup_run_imports (tenant_id, run_id, import_id)
           SELECT $1, $2, x FROM unnest($3::uuid[]) AS x`,
          [scoped.tenantId, row.id, importIds],
        );
      } catch (error) {
        if (pgErrorCode(error) === '23505') {
          throw new DomainError('CONFLICT', 'An import already belongs to a setup run');
        }
        throw error;
      }
      await client.query(
        `INSERT INTO worker_private.setup_queue (run_id, tenant_id, principal_id)
         VALUES ($1, $2, $3)`,
        [row.id, scoped.tenantId, scoped.principalId],
      );
      const run = toSetupRun(row);
      await appendAudit(scoped, {
        capability: 'import:create',
        targetType: 'setup_run',
        targetId: run.id,
        outcome: 'started',
        after: { state: 'RUNNING', items: run.items.length },
      });
      return run;
    },

    async get(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<SetupRunRow>(
        `SELECT ${SETUP_COLUMNS} FROM public.setup_runs WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : toSetupRun(row);
    },

    async list(tx, limit) {
      const scoped = asScopedTx(tx);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SETUP_LIST) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_SETUP_LIST}`,
        );
      }
      const { rows } = await scoped.client.query<SetupRunRow>(
        `SELECT ${SETUP_COLUMNS} FROM public.setup_runs
         ORDER BY created_at DESC, id DESC
         LIMIT $1`,
        [limit],
      );
      return rows.map(toSetupRun);
    },

    async save(tx, id, input) {
      const scoped = asScopedTx(tx);
      if (!SETUP_RUN_STATES.has(input.state)) {
        throw new DomainError('VALIDATION_ERROR', 'Unknown setup run state');
      }
      requireSetupItems(input.items);
      requireSetupSummary(input.summary);
      const anyWorking = input.items.some((item) => item.status === 'working');
      // finished_at marks a run that will not move again: DONE and FAILED
      // always, NEEDS_REVIEW only when no item is still being worked on.
      const finished =
        input.state === 'DONE' ||
        input.state === 'FAILED' ||
        (input.state === 'NEEDS_REVIEW' && !anyWorking);
      const { rows } = await scoped.client.query<SetupRunRow>(
        `UPDATE public.setup_runs
         SET state = $2,
             items = $3::jsonb,
             summary = $4::jsonb,
             finished_at = CASE WHEN $5::boolean THEN now() ELSE NULL END,
             updated_at = now()
         WHERE id = $1
         RETURNING ${SETUP_COLUMNS}`,
        [
          id,
          input.state,
          JSON.stringify(input.items),
          input.summary === null || input.summary === undefined
            ? null
            : JSON.stringify(input.summary),
          finished,
        ],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new DomainError('NOT_FOUND', 'Setup run not found');
      }
      return toSetupRun(row);
    },

    async recordAuto(tx, id, outcome, count) {
      const scoped = asScopedTx(tx);
      await appendAudit(scoped, {
        capability: 'import:approve',
        targetType: 'setup_run',
        targetId: id,
        outcome,
        after: { count },
      });
    },

    async markUndone(tx, id) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      const { rows } = await client.query<SetupRunRow>(
        `SELECT ${SETUP_COLUMNS} FROM public.setup_runs WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new DomainError('NOT_FOUND', 'Setup run not found');
      }
      if (row.state !== 'DONE' && row.state !== 'NEEDS_REVIEW') {
        throw new DomainError('CONFLICT', 'Only a finished setup run can be undone');
      }
      const items: SetupItem[] = (Array.isArray(row.items) ? row.items : []).map((item) => ({
        ...(item as SetupItem),
        status: 'undone',
        reasons: [],
        records: null,
        notes: (item as SetupItem).notes ?? [],
      }));
      const { rows: updated } = await client.query<SetupRunRow>(
        `UPDATE public.setup_runs
         SET state = 'UNDONE', undone_at = now(), undone_by = $2,
             items = $3::jsonb, updated_at = now()
         WHERE id = $1
         RETURNING ${SETUP_COLUMNS}`,
        [id, scoped.principalId, JSON.stringify(items)],
      );
      const updatedRow = updated[0];
      if (updatedRow === undefined) throw new Error('Setup run update returned no row');
      // An undone run needs no more orchestration; drop its queue row so the
      // worker never ticks it again.
      await client.query('DELETE FROM worker_private.setup_queue WHERE run_id = $1', [id]);
      await appendAudit(scoped, {
        capability: 'import:execute',
        targetType: 'setup_run',
        targetId: id,
        outcome: 'undone',
        before: { state: row.state },
        after: { state: 'UNDONE' },
      });
      return toSetupRun(updatedRow);
    },
  };
}

// ---------------------------------------------------------------- setup queue

interface SetupQueueClaimRow {
  run_id: string;
  tenant_id: string;
  principal_id: string;
}

// Cross-tenant worker queue, same claim pattern as the connector queue. The
// pool connects as bc_runtime, which holds the worker_private grant. Ids only.
export function createSetupQueue(pool: Pool): SetupQueue {
  return {
    async claim(limit, lockSecs) {
      const { rows } = await pool.query<SetupQueueClaimRow>(
        `UPDATE worker_private.setup_queue
         SET locked_until = now() + ($2 * interval '1 second')
         WHERE run_id IN (
           SELECT run_id FROM worker_private.setup_queue
           WHERE available_at <= now()
             AND (locked_until IS NULL OR locked_until < now())
           ORDER BY available_at, run_id
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING run_id, tenant_id, principal_id`,
        [limit, lockSecs],
      );
      return rows.map((row) => ({
        run_id: row.run_id,
        tenant_id: row.tenant_id,
        principal_id: row.principal_id,
      }));
    },

    async done(runId) {
      await pool.query('DELETE FROM worker_private.setup_queue WHERE run_id = $1', [runId]);
    },

    async retry(runId, retryAfterSecs) {
      await pool.query(
        `UPDATE worker_private.setup_queue
         SET available_at = now() + ($2 * interval '1 second'), locked_until = NULL
         WHERE run_id = $1`,
        [runId, retryAfterSecs],
      );
    },
  };
}

// ---------------------------------------------------------------- playbooks

const OBJECT_LABEL_EXPR = `COALESCE(
    NULLIF(btrim(COALESCE(o.data->>'name', '')), ''),
    NULLIF(btrim(COALESCE(o.data->>'title', '')), ''),
    NULLIF(btrim(COALESCE(o.data->>'email', '')), ''),
    'record ' || left(o.id::text, 8))`;

interface PlaybookRow {
  id: string;
  key: string;
  title: string;
  description: string;
  applies_to: PlaybookRecord['applies_to'];
  steps: unknown;
  source: 'starter' | 'custom';
  archived: boolean;
  open_runs: number;
}

// open_runs counts only OPEN runs; the subquery stays inside the same tenant
// through RLS and the explicit tenant match.
const PLAYBOOK_COLUMNS = `p.id, p.key, p.title, p.description, p.applies_to, p.steps, p.source,
  (p.archived_at IS NOT NULL) AS archived,
  (SELECT count(*)::int FROM public.playbook_runs r
   WHERE r.tenant_id = p.tenant_id AND r.playbook_id = p.id AND r.state = 'OPEN') AS open_runs`;

function toPlaybook(row: PlaybookRow): PlaybookRecord {
  return {
    id: row.id,
    key: row.key,
    title: row.title,
    description: row.description,
    applies_to: row.applies_to,
    steps: Array.isArray(row.steps) ? (row.steps as PlaybookStepDef[]) : [],
    source: row.source,
    archived: row.archived,
    open_runs: row.open_runs,
  };
}

async function loadPlaybook(client: PoolClient, id: string): Promise<PlaybookRecord | null> {
  const { rows } = await client.query<PlaybookRow>(
    `SELECT ${PLAYBOOK_COLUMNS} FROM public.playbooks p WHERE p.id = $1`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? null : toPlaybook(row);
}

function requirePlaybookKey(key: string): void {
  if (typeof key !== 'string' || !PLAYBOOK_KEY_PATTERN.test(key)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'A playbook key uses lowercase letters, digits and dashes and starts with a letter',
    );
  }
}

function requirePlaybookTitle(title: string): void {
  if (typeof title !== 'string' || title.length < 1 || title.length > MAX_TITLE_LENGTH) {
    throw new DomainError('VALIDATION_ERROR', 'A playbook title must be 1 to 120 characters');
  }
}

function requirePlaybookDescription(description: string): void {
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
    throw new DomainError('VALIDATION_ERROR', 'A playbook description must be 500 characters or fewer');
  }
}

function requireAppliesTo(appliesTo: unknown): void {
  if (appliesTo === undefined || appliesTo === null) return;
  if (typeof appliesTo !== 'string' || !APPLIES_TO_VALUES.has(appliesTo)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'applies_to must be contact, company, deal, campaign or empty',
    );
  }
}

function requirePlaybookSteps(steps: unknown): asserts steps is PlaybookStepDef[] {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEP_COUNT) {
    throw new DomainError('VALIDATION_ERROR', 'A playbook needs 1 to 20 steps');
  }
  for (const step of steps) {
    if (step === null || typeof step !== 'object') {
      throw new DomainError('VALIDATION_ERROR', 'Every playbook step needs a title');
    }
    const candidate = step as PlaybookStepDef;
    if (
      typeof candidate.title !== 'string' ||
      candidate.title.trim().length === 0 ||
      candidate.title.length > MAX_STEP_TITLE_LENGTH
    ) {
      throw new DomainError('VALIDATION_ERROR', 'Every step needs a title of 140 characters or fewer');
    }
    if (
      candidate.detail !== undefined &&
      (typeof candidate.detail !== 'string' || candidate.detail.length > MAX_STEP_DETAIL_LENGTH)
    ) {
      throw new DomainError('VALIDATION_ERROR', 'A step detail must be 300 characters or fewer');
    }
  }
}

// ---------------------------------------------------------------- playbook runs

interface PlaybookRunRow {
  id: string;
  playbook_id: string;
  object_id: string;
  state: 'OPEN' | 'DONE' | 'CANCELLED';
  steps_snapshot: unknown;
  progress: unknown;
  started_by: string;
  started_at: Date | string;
  finished_at: Date | string | null;
  due_at: Date | string | null;
  playbook_key: string;
  playbook_title: string;
  object_type: string;
  object_label: string;
  started_at_us: string | null;
}

const RUN_COLUMNS = `r.id, r.playbook_id, r.object_id, r.state, r.steps_snapshot, r.progress,
  r.started_by, r.started_at, r.finished_at, r.due_at,
  p.key AS playbook_key, p.title AS playbook_title,
  t.key AS object_type, ${OBJECT_LABEL_EXPR} AS object_label,
  to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at_us`;

const RUN_FROM = `FROM public.playbook_runs r
  JOIN public.playbooks p ON p.tenant_id = r.tenant_id AND p.id = r.playbook_id
  JOIN public.objects o ON o.tenant_id = r.tenant_id AND o.id = r.object_id
  JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id`;

interface ProgressMark {
  done: boolean;
  done_by: string | null;
  done_at: string | null;
}

function toProgressMark(value: unknown): ProgressMark {
  const mark = (value ?? {}) as Record<string, unknown>;
  return {
    done: mark['done'] === true,
    done_by: typeof mark['done_by'] === 'string' ? mark['done_by'] : null,
    done_at: typeof mark['done_at'] === 'string' ? mark['done_at'] : null,
  };
}

// steps is the snapshot merged with progress by position; a missing or short
// progress entry reads as not done.
function mergeRunSteps(row: PlaybookRunRow): PlaybookRunStep[] {
  const snapshot = Array.isArray(row.steps_snapshot) ? row.steps_snapshot : [];
  const progress = Array.isArray(row.progress) ? row.progress : [];
  return snapshot.map((entry, index) => {
    const step = (entry ?? {}) as PlaybookStepDef;
    const mark = toProgressMark(progress[index]);
    const merged: PlaybookRunStep = {
      title: typeof step.title === 'string' ? step.title : '',
      done: mark.done,
      done_by: mark.done_by,
      done_at: mark.done_at,
    };
    if (typeof step.detail === 'string') merged.detail = step.detail;
    return merged;
  });
}

function toRunRecord(row: PlaybookRunRow): PlaybookRunRecord {
  return {
    id: row.id,
    playbook_id: row.playbook_id,
    playbook_key: row.playbook_key,
    playbook_title: row.playbook_title,
    object_id: row.object_id,
    object_label: row.object_label,
    object_type: row.object_type,
    state: row.state,
    steps: mergeRunSteps(row),
    started_by: row.started_by,
    started_at: iso(row.started_at),
    finished_at: isoOrNull(row.finished_at),
    due_at: isoOrNull(row.due_at),
  };
}

async function loadRunRecord(client: PoolClient, id: string): Promise<PlaybookRunRecord | null> {
  const { rows } = await client.query<PlaybookRunRow>(
    `SELECT ${RUN_COLUMNS} ${RUN_FROM} WHERE r.id = $1`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? null : toRunRecord(row);
}

export function createPlaybookRepository(): PlaybookRepository {
  return {
    async list(tx, query) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<PlaybookRow>(
        `SELECT ${PLAYBOOK_COLUMNS} FROM public.playbooks p
         WHERE ($1::boolean OR p.archived_at IS NULL)
         ORDER BY (p.archived_at IS NOT NULL), p.title, p.id`,
        [query.include_archived === true],
      );
      return rows.map(toPlaybook);
    },

    async get(tx, id) {
      const scoped = asScopedTx(tx);
      return loadPlaybook(scoped.client, id);
    },

    async getByKey(tx, key) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<PlaybookRow>(
        `SELECT ${PLAYBOOK_COLUMNS} FROM public.playbooks p WHERE p.key = $1`,
        [key],
      );
      const row = rows[0];
      return row === undefined ? null : toPlaybook(row);
    },

    async installStarters(tx, starters) {
      const scoped = asScopedTx(tx);
      if (!Array.isArray(starters)) {
        throw new DomainError('VALIDATION_ERROR', 'Starters must be a list of playbooks');
      }
      for (const starter of starters) {
        requirePlaybookKey(starter.key);
        requirePlaybookTitle(starter.title);
        requirePlaybookDescription(starter.description ?? '');
        requireAppliesTo(starter.applies_to);
        requirePlaybookSteps(starter.steps);
      }
      let inserted = 0;
      for (const starter of starters) {
        const { rows } = await scoped.client.query<{ id: string }>(
          `INSERT INTO public.playbooks
             (tenant_id, key, title, description, applies_to, steps, source, created_by)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'starter', $7)
           ON CONFLICT (tenant_id, key) DO NOTHING
           RETURNING id`,
          [
            scoped.tenantId,
            starter.key,
            starter.title,
            starter.description ?? '',
            starter.applies_to ?? null,
            JSON.stringify(starter.steps),
            scoped.principalId,
          ],
        );
        inserted += rows.length;
      }
      if (inserted > 0) {
        await appendAudit(scoped, {
          capability: 'workspace:admin',
          targetType: 'playbook',
          outcome: 'installed',
          after: { installed: inserted },
        });
      }
      return inserted;
    },

    async create(tx, input) {
      const scoped = asScopedTx(tx);
      requirePlaybookKey(input.key);
      requirePlaybookTitle(input.title);
      requirePlaybookDescription(input.description ?? '');
      requireAppliesTo(input.applies_to);
      requirePlaybookSteps(input.steps);
      const client = scoped.client;
      let playbookId: string;
      try {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO public.playbooks
             (tenant_id, key, title, description, applies_to, steps, source, created_by)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'custom', $7)
           RETURNING id`,
          [
            scoped.tenantId,
            input.key,
            input.title,
            input.description ?? '',
            input.applies_to ?? null,
            JSON.stringify(input.steps),
            scoped.principalId,
          ],
        );
        const inserted = rows[0];
        if (inserted === undefined) throw new Error('Playbook insert returned no row');
        playbookId = inserted.id;
      } catch (error) {
        if (pgErrorCode(error) === '23505') {
          throw new DomainError('CONFLICT', 'A playbook with this key already exists');
        }
        throw error;
      }
      const record = await loadPlaybook(client, playbookId);
      if (record === null) throw new Error('Playbook insert returned no row');
      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'playbook',
        targetId: record.id,
        outcome: 'created',
        after: { key: record.key, source: 'custom' },
      });
      return record;
    },

    async update(tx, id, patch) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      const fields: string[] = [];
      if (patch.title !== undefined) {
        requirePlaybookTitle(patch.title);
        fields.push('title');
      }
      if (patch.description !== undefined) {
        requirePlaybookDescription(patch.description);
        fields.push('description');
      }
      if (patch.steps !== undefined) {
        requirePlaybookSteps(patch.steps);
        fields.push('steps');
      }
      if (patch.archived !== undefined) {
        if (typeof patch.archived !== 'boolean') {
          throw new DomainError('VALIDATION_ERROR', 'archived must be a boolean');
        }
        fields.push('archived');
      }
      if (fields.length === 0) {
        throw new DomainError('VALIDATION_ERROR', 'Nothing to update');
      }
      const { rows: existing } = await client.query<{ id: string }>(
        'SELECT id FROM public.playbooks WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (existing[0] === undefined) {
        throw new DomainError('NOT_FOUND', 'Playbook not found');
      }
      const sets: string[] = [];
      const params: unknown[] = [id];
      if (patch.title !== undefined) {
        params.push(patch.title);
        sets.push(`title = $${params.length}`);
      }
      if (patch.description !== undefined) {
        params.push(patch.description);
        sets.push(`description = $${params.length}`);
      }
      if (patch.steps !== undefined) {
        params.push(JSON.stringify(patch.steps));
        sets.push(`steps = $${params.length}::jsonb`);
      }
      if (patch.archived !== undefined) {
        params.push(patch.archived);
        sets.push(`archived_at = CASE WHEN $${params.length}::boolean THEN now() ELSE NULL END`);
      }
      await client.query(
        `UPDATE public.playbooks SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`,
        params,
      );
      const record = await loadPlaybook(client, id);
      if (record === null) throw new Error('Playbook update returned no row');
      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'playbook',
        targetId: id,
        outcome: 'updated',
        after: { fields },
      });
      return record;
    },

    async startRun(tx, input) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      if (
        input.due_at !== undefined &&
        input.due_at !== null &&
        Number.isNaN(Date.parse(input.due_at))
      ) {
        throw new DomainError('VALIDATION_ERROR', 'due_at must be a valid timestamp');
      }
      const { rows: playbookRows } = await client.query<{
        id: string;
        applies_to: PlaybookRecord['applies_to'];
        steps: unknown;
        archived_at: Date | string | null;
      }>(
        'SELECT id, applies_to, steps, archived_at FROM public.playbooks WHERE id = $1',
        [input.playbook_id],
      );
      const playbook = playbookRows[0];
      if (playbook === undefined || playbook.archived_at !== null) {
        throw new DomainError('NOT_FOUND', 'Playbook not found');
      }
      const { rows: objectRows } = await client.query<{
        id: string;
        type_key: string;
        label: string;
      }>(
        `SELECT o.id, t.key AS type_key, ${OBJECT_LABEL_EXPR} AS label
         FROM public.objects o
         JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
         WHERE o.id = $1 AND o.deleted_at IS NULL`,
        [input.object_id],
      );
      const object = objectRows[0];
      if (object === undefined) {
        throw new DomainError('NOT_FOUND', 'Record not found');
      }
      if (playbook.applies_to !== null && playbook.applies_to !== object.type_key) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'This playbook is meant for a different kind of record',
        );
      }
      const steps = Array.isArray(playbook.steps) ? playbook.steps : [];
      const progress = steps.map(() => ({ done: false, done_by: null, done_at: null }));
      let runId: string;
      try {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO public.playbook_runs
             (tenant_id, playbook_id, object_id, steps_snapshot, progress, started_by, due_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7::timestamptz)
           RETURNING id`,
          [
            scoped.tenantId,
            playbook.id,
            object.id,
            JSON.stringify(steps),
            JSON.stringify(progress),
            scoped.principalId,
            input.due_at ?? null,
          ],
        );
        const inserted = rows[0];
        if (inserted === undefined) throw new Error('Playbook run insert returned no row');
        runId = inserted.id;
      } catch (error) {
        // The partial unique index allows one OPEN run per playbook and record;
        // a concurrent start loses here and reports CONFLICT.
        if (pgErrorCode(error) === '23505') {
          throw new DomainError('CONFLICT', 'This playbook is already open on this record');
        }
        throw error;
      }
      const record = await loadRunRecord(client, runId);
      if (record === null) throw new Error('Playbook run insert returned no row');
      await appendAudit(scoped, {
        capability: 'object:update',
        targetType: 'playbook_run',
        targetId: runId,
        outcome: 'started',
        after: { playbook_id: playbook.id, object_id: object.id, steps: steps.length },
      });
      return record;
    },

    async listRuns(tx, query): Promise<Page<PlaybookRunRecord>> {
      const scoped = asScopedTx(tx);
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUN_PAGE_SIZE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_RUN_PAGE_SIZE}`,
        );
      }
      if (query.state !== undefined && !PLAYBOOK_RUN_STATES.has(query.state)) {
        throw new DomainError('VALIDATION_ERROR', 'Unknown playbook run state');
      }
      const params: unknown[] = [];
      let where = 'TRUE';
      if (query.object_id !== undefined) {
        params.push(query.object_id);
        where += ` AND r.object_id = $${params.length}`;
      }
      if (query.state !== undefined) {
        params.push(query.state);
        where += ` AND r.state = $${params.length}`;
      }
      if (query.started_by !== undefined) {
        params.push(query.started_by);
        where += ` AND r.started_by = $${params.length}`;
      }
      if (query.cursor !== undefined) {
        const position = decodeCursor(query.cursor);
        params.push(position.createdAt, position.id);
        where += ` AND (r.started_at, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      params.push(limit + 1);
      const { rows } = await scoped.client.query<PlaybookRunRow>(
        `SELECT ${RUN_COLUMNS} ${RUN_FROM}
         WHERE ${where}
         ORDER BY r.started_at DESC, r.id DESC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(toRunRecord);
      const lastRow = pageRows[pageRows.length - 1];
      return {
        items,
        nextCursor:
          hasMore && lastRow !== undefined
            ? encodeCursor({
                createdAt: lastRow.started_at_us ?? iso(lastRow.started_at),
                id: lastRow.id,
              })
            : null,
      };
    },

    async getRun(tx, id) {
      const scoped = asScopedTx(tx);
      return loadRunRecord(scoped.client, id);
    },

    async setStep(tx, runId, index, done) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      if (typeof done !== 'boolean') {
        throw new DomainError('VALIDATION_ERROR', 'done must be a boolean');
      }
      if (!Number.isInteger(index) || index < 0) {
        throw new DomainError('VALIDATION_ERROR', 'Step index must be a non-negative integer');
      }
      const { rows } = await client.query<{
        id: string;
        state: string;
        playbook_id: string;
        object_id: string;
        steps_snapshot: unknown;
        progress: unknown;
      }>(
        `SELECT id, state, playbook_id, object_id, steps_snapshot, progress
         FROM public.playbook_runs WHERE id = $1 FOR UPDATE`,
        [runId],
      );
      const run = rows[0];
      if (run === undefined) {
        throw new DomainError('NOT_FOUND', 'Playbook run not found');
      }
      if (run.state === 'CANCELLED') {
        throw new DomainError('CONFLICT', 'This run was cancelled');
      }
      const snapshot = Array.isArray(run.steps_snapshot) ? run.steps_snapshot : [];
      const stored = Array.isArray(run.progress) ? run.progress : [];
      if (index >= snapshot.length) {
        throw new DomainError('VALIDATION_ERROR', 'Step index out of range');
      }
      // Normalize progress to the snapshot length so a short or missing entry
      // reads as not done and the write always stays aligned.
      const marks = snapshot.map((_, position) => toProgressMark(stored[position]));
      let newState: 'OPEN' | 'DONE' = 'OPEN';
      if (run.state === 'DONE') {
        if (done) {
          throw new DomainError('CONFLICT', 'This run is already done');
        }
        // Un-ticking a finished run reopens it only when no other OPEN run of
        // the same playbook and record exists; the partial unique index is
        // the backstop.
        const { rows: openOthers } = await client.query(
          `SELECT 1 FROM public.playbook_runs
           WHERE playbook_id = $1 AND object_id = $2 AND state = 'OPEN' AND id <> $3
           LIMIT 1`,
          [run.playbook_id, run.object_id, runId],
        );
        if (openOthers.length > 0) {
          throw new DomainError(
            'CONFLICT',
            'Another run of this playbook is already open on this record',
          );
        }
      }
      const mark = marks[index];
      if (mark !== undefined) {
        mark.done = done;
        mark.done_by = done ? scoped.principalId : null;
        mark.done_at = done ? new Date().toISOString() : null;
      }
      if (marks.every((entry) => entry.done)) {
        newState = 'DONE';
      }
      await client.query(
        `UPDATE public.playbook_runs
         SET progress = $2::jsonb, state = $3,
             finished_at = CASE WHEN $3 = 'DONE' THEN now() ELSE NULL END
         WHERE id = $1`,
        [runId, JSON.stringify(marks), newState],
      );
      const record = await loadRunRecord(client, runId);
      if (record === null) throw new Error('Playbook run update returned no row');
      await appendAudit(scoped, {
        capability: 'object:update',
        targetType: 'playbook_run',
        targetId: runId,
        outcome: 'step',
        after: { index, done, state: newState },
      });
      return record;
    },

    async cancelRun(tx, runId) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      const { rows } = await client.query<{ state: string }>(
        'SELECT state FROM public.playbook_runs WHERE id = $1 FOR UPDATE',
        [runId],
      );
      const run = rows[0];
      if (run === undefined) {
        throw new DomainError('NOT_FOUND', 'Playbook run not found');
      }
      if (run.state !== 'OPEN') {
        throw new DomainError('CONFLICT', 'Only an open run can be cancelled');
      }
      await client.query(
        `UPDATE public.playbook_runs
         SET state = 'CANCELLED', finished_at = now()
         WHERE id = $1`,
        [runId],
      );
      const record = await loadRunRecord(client, runId);
      if (record === null) throw new Error('Playbook run update returned no row');
      await appendAudit(scoped, {
        capability: 'object:update',
        targetType: 'playbook_run',
        targetId: runId,
        outcome: 'cancelled',
        after: { state: 'CANCELLED' },
      });
      return record;
    },
  };
}
