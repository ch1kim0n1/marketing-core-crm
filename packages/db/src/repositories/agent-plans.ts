import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import { AGENT_STEP_TYPES } from '@bc/contracts';
import type {
  ActionLogEntry,
  AgentActionLogReader,
  AgentAuthority,
  AgentAuthorityRepository,
  AgentPlanRecord,
  AgentPlanRepository,
  AgentPlanState,
  AgentStep,
  AgentStepOutcome,
  AgentStepResult,
  AgentStepType,
  ManagementReader,
  ManagementSummary,
  Page,
} from '@bc/contracts';

import { decodeCursor, encodeCursor } from '../cursor.ts';
import { appendAudit, asScopedTx } from '../tx.ts';

// M11b governed AI plans (CONTRACTS section 2). A plan row is the proposal;
// agent_approvals, agent_executions and agent_execution_steps are written by
// recordExecution inside the same transaction as the plan state change. EXPIRED
// is computed on read (PROPOSED past expires_at) and never stored.

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_OPEN_PLANS = 50;
const MAX_TITLE_LENGTH = 120;
const MAX_REASON_LENGTH = 200;
const MAX_ERROR_LENGTH = 200;
const MIN_PLAN_STEPS = 1;
const MAX_PLAN_STEPS = 25;
const PLAN_HASH_PATTERN = /^[a-f0-9]{64}$/;
const AGENT_STEP_TYPE_SET: ReadonlySet<string> = new Set(AGENT_STEP_TYPES);
const STEP_STATES: ReadonlySet<string> = new Set(['done', 'failed', 'undone', 'skipped']);
const UNDO_STEP_STATES: ReadonlySet<string> = new Set(['undone', 'skipped']);

interface PlanRow {
  id: string;
  title: string;
  source: 'api' | 'assistant';
  state: AgentPlanState;
  principal_id: string;
  steps: AgentStep[];
  plan_hash: string;
  created_at: Date | string;
  created_at_us: string | null;
  expires_at: Date | string;
  decided_at: Date | string | null;
  decided_by: string | null;
  reject_reason: string | null;
  auto: boolean;
}

interface ExecutionInfo {
  executionId: string;
  finished_at: string | null;
  error: string | null;
  undone_at: string | null;
  steps: AgentStepOutcome[];
}

// state is the computed read state: a stored PROPOSED row past expires_at
// reports EXPIRED. created_at_us keeps microsecond precision for the cursor.
const PLAN_COLUMNS = `id, title, source,
  CASE WHEN state = 'PROPOSED' AND expires_at <= now() THEN 'EXPIRED' ELSE state END AS state,
  principal_id, steps, plan_hash, created_at, expires_at, decided_at, decided_by,
  reject_reason, auto,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us`;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function toPlanRecord(row: PlanRow, execution?: ExecutionInfo): AgentPlanRecord {
  return {
    id: row.id,
    title: row.title,
    source: row.source,
    state: row.state,
    principal_id: row.principal_id,
    steps: Array.isArray(row.steps) ? row.steps : [],
    plan_hash: row.plan_hash,
    created_at: iso(row.created_at),
    expires_at: iso(row.expires_at),
    decided_at: isoOrNull(row.decided_at),
    decided_by: row.decided_by,
    reject_reason: row.reject_reason,
    auto: row.auto,
    execution:
      execution === undefined
        ? null
        : {
            finished_at: execution.finished_at,
            error: execution.error,
            undone_at: execution.undone_at,
            steps: execution.steps,
          },
  };
}

// Loads the latest execution of each plan plus its steps. A plan can hold at
// most one execution in practice (recordExecution requires PROPOSED), but the
// ordering keeps the newest if that ever changes.
async function loadPlanExecutions(
  client: PoolClient,
  planIds: string[],
): Promise<Map<string, ExecutionInfo>> {
  const result = new Map<string, ExecutionInfo>();
  if (planIds.length === 0) return result;
  const { rows } = await client.query<{
    plan_id: string;
    execution_id: string;
    finished_at: Date | string | null;
    error: string | null;
    undone_at: Date | string | null;
    step_number: number | null;
    capability: string | null;
    step_state: AgentStepOutcome['state'] | null;
    step_result: AgentStepResult | null;
  }>(
    `SELECT e.plan_id, e.id AS execution_id, e.finished_at, e.error, e.undone_at,
            s.step_number, s.capability, s.state AS step_state, s.result AS step_result
     FROM public.agent_executions e
     LEFT JOIN public.agent_execution_steps s
       ON s.tenant_id = e.tenant_id AND s.execution_id = e.id
     WHERE e.plan_id = ANY($1::uuid[])
     ORDER BY e.started_at DESC, e.id DESC, s.step_number ASC`,
    [planIds],
  );
  for (const row of rows) {
    let info = result.get(row.plan_id);
    if (info === undefined) {
      info = {
        executionId: row.execution_id,
        finished_at: isoOrNull(row.finished_at),
        error: row.error,
        undone_at: isoOrNull(row.undone_at),
        steps: [],
      };
      result.set(row.plan_id, info);
    }
    if (row.execution_id !== info.executionId) continue;
    if (row.step_number === null || row.capability === null || row.step_state === null) continue;
    info.steps.push({
      step: row.step_number,
      type: row.capability as AgentStepType,
      state: row.step_state,
      result: row.step_result ?? {},
    });
  }
  return result;
}

async function lockPlan(client: PoolClient, id: string): Promise<PlanRow> {
  const { rows } = await client.query<PlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM public.agent_plans WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new DomainError('NOT_FOUND', 'Agent plan not found');
  }
  return row;
}

// The computed state already reports EXPIRED for a PROPOSED row past
// expires_at, so anything but PROPOSED is decided or expired.
function requireOpenPlan(plan: PlanRow, verb: string): void {
  if (plan.state !== 'PROPOSED') {
    throw new DomainError(
      'CONFLICT',
      `Only a proposed plan that has not expired can be ${verb}`,
    );
  }
}

function requireCreateInput(input: {
  title: string;
  source: 'api' | 'assistant';
  steps: AgentStep[];
  plan_hash: string;
  expires_at: string;
  auto: boolean;
}): void {
  if (typeof input.title !== 'string' || input.title.length > MAX_TITLE_LENGTH) {
    throw new DomainError('VALIDATION_ERROR', 'A plan title must be 120 characters or fewer');
  }
  if (input.source !== 'api' && input.source !== 'assistant') {
    throw new DomainError('VALIDATION_ERROR', 'Plan source must be api or assistant');
  }
  if (!PLAN_HASH_PATTERN.test(input.plan_hash)) {
    throw new DomainError('VALIDATION_ERROR', 'plan_hash must be 64 lowercase hex characters');
  }
  if (
    !Array.isArray(input.steps) ||
    input.steps.length < MIN_PLAN_STEPS ||
    input.steps.length > MAX_PLAN_STEPS
  ) {
    throw new DomainError('VALIDATION_ERROR', 'A plan must have 1 to 25 steps');
  }
  if (Number.isNaN(Date.parse(input.expires_at))) {
    throw new DomainError('VALIDATION_ERROR', 'expires_at must be a valid timestamp');
  }
  if (typeof input.auto !== 'boolean') {
    throw new DomainError('VALIDATION_ERROR', 'auto must be a boolean');
  }
}

function requireStepOutcomes(steps: AgentStepOutcome[], allowed: ReadonlySet<string>): void {
  for (const step of steps) {
    if (!Number.isInteger(step.step) || step.step < 0) {
      throw new DomainError('VALIDATION_ERROR', 'A step number must be a non-negative integer');
    }
    if (typeof step.type !== 'string' || !AGENT_STEP_TYPE_SET.has(step.type)) {
      throw new DomainError('VALIDATION_ERROR', 'Unknown agent step type');
    }
    if (typeof step.state !== 'string' || !allowed.has(step.state)) {
      throw new DomainError('VALIDATION_ERROR', 'Unknown agent step state');
    }
  }
}

export function createAgentPlanRepository(): AgentPlanRepository {
  return {
    async create(tx, input): Promise<AgentPlanRecord> {
      const scoped = asScopedTx(tx);
      requireCreateInput(input);
      const client = scoped.client;
      // Serialize the open-plan count per tenant so two creates cannot both
      // pass the 50 plan check at the same time.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${scoped.tenantId}:agent-plans`,
      ]);
      const { rows: openRows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.agent_plans
         WHERE state = 'PROPOSED' AND expires_at > now()`,
      );
      if ((openRows[0]?.n ?? 0) >= MAX_OPEN_PLANS) {
        throw new DomainError('CONFLICT', 'This workspace already has 50 open plans');
      }
      const { rows } = await client.query<PlanRow>(
        `INSERT INTO public.agent_plans
           (tenant_id, principal_id, plan_hash, state, steps, expires_at, title, source, auto)
         VALUES ($1, $2, $3, 'PROPOSED', $4::jsonb, $5, $6, $7, $8)
         RETURNING ${PLAN_COLUMNS}`,
        [
          scoped.tenantId,
          scoped.principalId,
          input.plan_hash,
          JSON.stringify(input.steps),
          input.expires_at,
          input.title,
          input.source,
          input.auto,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Agent plan insert returned no row');
      const record = toPlanRecord(row);
      await appendAudit(scoped, {
        capability: 'agent:plan',
        targetType: 'agent_plan',
        targetId: record.id,
        outcome: 'proposed',
        after: {
          state: 'PROPOSED',
          source: record.source,
          auto: record.auto,
          steps: record.steps.length,
        },
      });
      return record;
    },

    async get(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<PlanRow>(
        `SELECT ${PLAN_COLUMNS} FROM public.agent_plans WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) return null;
      const executions = await loadPlanExecutions(scoped.client, [row.id]);
      return toPlanRecord(row, executions.get(row.id));
    },

    async list(tx, query): Promise<Page<AgentPlanRecord>> {
      const scoped = asScopedTx(tx);
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`,
        );
      }
      const params: unknown[] = [];
      let where = 'TRUE';
      const state = query.state;
      if (state === 'EXPIRED') {
        where += ` AND state = 'PROPOSED' AND expires_at <= now()`;
      } else if (state === 'PROPOSED') {
        where += ` AND state = 'PROPOSED' AND expires_at > now()`;
      } else if (state !== undefined) {
        params.push(state);
        where += ` AND state = $${params.length}`;
      }
      if (query.principal_id !== undefined) {
        params.push(query.principal_id);
        where += ` AND principal_id = $${params.length}`;
      }
      if (query.cursor !== undefined) {
        const position = decodeCursor(query.cursor);
        params.push(position.createdAt, position.id);
        where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      params.push(limit + 1);

      const { rows } = await scoped.client.query<PlanRow>(
        `SELECT ${PLAN_COLUMNS} FROM public.agent_plans
         WHERE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const executions = await loadPlanExecutions(
        scoped.client,
        pageRows.map((row) => row.id),
      );
      const items = pageRows.map((row) => toPlanRecord(row, executions.get(row.id)));
      const lastRow = pageRows[pageRows.length - 1];
      return {
        items,
        nextCursor:
          hasMore && lastRow !== undefined
            ? encodeCursor({
                createdAt: lastRow.created_at_us ?? iso(lastRow.created_at),
                id: lastRow.id,
              })
            : null,
      };
    },

    async pendingCount(tx, principalId) {
      const scoped = asScopedTx(tx);
      const params: unknown[] = [];
      let where = `state = 'PROPOSED' AND expires_at > now()`;
      if (principalId !== undefined) {
        params.push(principalId);
        where += ` AND principal_id = $${params.length}`;
      }
      const { rows } = await scoped.client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.agent_plans WHERE ${where}`,
        params,
      );
      return rows[0]?.n ?? 0;
    },

    async reject(tx, id, reason) {
      const scoped = asScopedTx(tx);
      if (reason !== null && reason.length > MAX_REASON_LENGTH) {
        throw new DomainError('VALIDATION_ERROR', 'A reject reason must be 200 characters or fewer');
      }
      const plan = await lockPlan(scoped.client, id);
      requireOpenPlan(plan, 'rejected');
      const { rows } = await scoped.client.query<PlanRow>(
        `UPDATE public.agent_plans
         SET state = 'REJECTED', decided_at = now(), decided_by = $2, reject_reason = $3
         WHERE id = $1
         RETURNING ${PLAN_COLUMNS}`,
        [id, scoped.principalId, reason],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Agent plan update returned no row');
      await appendAudit(scoped, {
        capability: 'agent:execute',
        targetType: 'agent_plan',
        targetId: id,
        outcome: 'rejected',
        before: { state: 'PROPOSED' },
        after: { state: 'REJECTED', reject_reason: reason },
      });
      const executions = await loadPlanExecutions(scoped.client, [id]);
      return toPlanRecord(row, executions.get(id));
    },

    async recordExecution(tx, id, input) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      if (input.outcome !== 'DONE' && input.outcome !== 'FAILED') {
        throw new DomainError('VALIDATION_ERROR', 'Execution outcome must be DONE or FAILED');
      }
      if (input.error !== undefined && input.error.length > MAX_ERROR_LENGTH) {
        throw new DomainError('VALIDATION_ERROR', 'An execution error must be 200 characters or fewer');
      }
      requireStepOutcomes(input.steps, STEP_STATES);
      const plan = await lockPlan(client, id);
      requireOpenPlan(plan, 'executed');

      await client.query(
        `INSERT INTO public.agent_approvals (tenant_id, plan_id, approved_by, plan_hash, expires_at)
         VALUES ($1, $2, $3, $4, now())`,
        [scoped.tenantId, id, scoped.principalId, plan.plan_hash],
      );
      const { rows: execRows } = await client.query<{ id: string; finished_at: Date | string }>(
        `INSERT INTO public.agent_executions (tenant_id, plan_id, state, error, finished_at)
         VALUES ($1, $2, $3, $4, now())
         RETURNING id, finished_at`,
        [scoped.tenantId, id, input.outcome, input.error ?? null],
      );
      const execution = execRows[0];
      if (execution === undefined) throw new Error('Agent execution insert returned no row');

      for (const step of input.steps) {
        await client.query(
          `INSERT INTO public.agent_execution_steps
             (tenant_id, execution_id, step_number, capability, state, result)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            scoped.tenantId,
            execution.id,
            step.step,
            step.type,
            step.state,
            JSON.stringify(step.result ?? {}),
          ],
        );
      }

      const { rows } = await client.query<PlanRow>(
        `UPDATE public.agent_plans
         SET state = $2, decided_at = now(), decided_by = $3
         WHERE id = $1
         RETURNING ${PLAN_COLUMNS}`,
        [id, input.outcome, scoped.principalId],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Agent plan update returned no row');
      await appendAudit(scoped, {
        capability: 'agent:execute',
        targetType: 'agent_plan',
        targetId: id,
        outcome: input.outcome === 'DONE' ? 'executed' : 'failed',
        after: { state: input.outcome, error: input.error ?? null },
      });

      const info: ExecutionInfo = {
        executionId: execution.id,
        finished_at: iso(execution.finished_at),
        error: input.error ?? null,
        undone_at: null,
        steps: input.steps.map((step) => ({
          step: step.step,
          type: step.type,
          state: step.state,
          result: step.result ?? {},
        })),
      };
      return toPlanRecord(row, info);
    },

    async recordUndo(tx, id, steps) {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      requireStepOutcomes(steps, UNDO_STEP_STATES);
      const plan = await lockPlan(client, id);
      if (plan.state !== 'DONE') {
        throw new DomainError('CONFLICT', 'Only a completed plan can be undone');
      }
      const { rows: execRows } = await client.query<{ id: string; undone_at: Date | string | null }>(
        `SELECT id, undone_at FROM public.agent_executions
         WHERE plan_id = $1
         ORDER BY started_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [id],
      );
      const execution = execRows[0];
      if (execution === undefined || execution.undone_at !== null) {
        throw new DomainError('CONFLICT', 'This plan has no execution left to undo');
      }

      const { rows: priorRows } = await client.query<{
        step_number: number;
        result: Record<string, unknown> | null;
      }>(
        `SELECT step_number, result FROM public.agent_execution_steps WHERE execution_id = $1`,
        [execution.id],
      );
      const prior = new Map(priorRows.map((row) => [row.step_number, row.result ?? {}]));

      for (const step of steps) {
        // Skipped steps keep their stored result (object ids, versions) and
        // gain the undo reason in result.error. Undone steps store the input.
        const result =
          step.state === 'skipped'
            ? ({ ...(prior.get(step.step) ?? {}), ...(step.result ?? {}) } as AgentStepResult)
            : (step.result ?? {});
        await client.query(
          `UPDATE public.agent_execution_steps
           SET state = $3, result = $4::jsonb
           WHERE execution_id = $1 AND step_number = $2`,
          [execution.id, step.step, step.state, JSON.stringify(result)],
        );
      }

      await client.query(
        `UPDATE public.agent_executions SET undone_at = now(), undone_by = $2 WHERE id = $1`,
        [execution.id, scoped.principalId],
      );
      const { rows } = await client.query<PlanRow>(
        `UPDATE public.agent_plans SET state = 'UNDONE' WHERE id = $1 RETURNING ${PLAN_COLUMNS}`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Agent plan update returned no row');
      await appendAudit(scoped, {
        capability: 'agent:execute',
        targetType: 'agent_plan',
        targetId: id,
        outcome: 'undone',
        before: { state: 'DONE' },
        after: { state: 'UNDONE' },
      });
      const executions = await loadPlanExecutions(client, [id]);
      return toPlanRecord(row, executions.get(id));
    },

    async autoStepsToday(tx, type) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM public.agent_execution_steps st
         JOIN public.agent_executions e
           ON e.tenant_id = st.tenant_id AND e.id = st.execution_id
         JOIN public.agent_plans p
           ON p.tenant_id = e.tenant_id AND p.id = e.plan_id
         WHERE st.capability = $1
           AND e.state = 'DONE'
           AND p.auto
           AND e.started_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`,
        [type],
      );
      return rows[0]?.n ?? 0;
    },
  };
}

export function createAgentAuthorityRepository(): AgentAuthorityRepository {
  return {
    async get(tx): Promise<AgentAuthority> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ agent_authority: AgentAuthority }>(
        `SELECT agent_authority FROM public.workspace_settings WHERE tenant_id = $1`,
        [scoped.tenantId],
      );
      return rows[0]?.agent_authority ?? {};
    },

    async set(tx, authority): Promise<AgentAuthority> {
      const scoped = asScopedTx(tx);
      // Only agent_authority is written; the model key and ai_enabled columns
      // on the same row keep their values.
      const { rows } = await scoped.client.query<{ agent_authority: AgentAuthority }>(
        `INSERT INTO public.workspace_settings (tenant_id, agent_authority, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, now())
         ON CONFLICT (tenant_id) DO UPDATE
           SET agent_authority = EXCLUDED.agent_authority,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()
         RETURNING agent_authority`,
        [scoped.tenantId, JSON.stringify(authority), scoped.principalId],
      );
      const stored = rows[0]?.agent_authority ?? {};
      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'workspace_settings',
        targetId: scoped.tenantId,
        after: { agent_authority: stored },
      });
      return stored;
    },
  };
}

interface ActionRow {
  id: string;
  at: Date | string;
  at_us: string;
  event: ActionLogEntry['event'];
  plan_id: string;
  title: string;
  source: 'api' | 'assistant';
  actor_id: string | null;
  actor_role: string | null;
  actor_email: string | null;
  step_count: number;
  objects: unknown;
  auto: boolean;
}

function toActionEntry(row: ActionRow): ActionLogEntry {
  const raw = Array.isArray(row.objects) ? row.objects : [];
  const objects = raw
    .map((item) => {
      if (item === null || typeof item !== 'object') return null;
      const candidate = item as { id?: unknown; step?: unknown };
      if (typeof candidate.id !== 'string' || typeof candidate.step !== 'string') return null;
      return { id: candidate.id, step: candidate.step as AgentStepType };
    })
    .filter((entry): entry is { id: string; step: AgentStepType } => entry !== null)
    .slice(0, 5);
  return {
    id: row.id,
    at: iso(row.at),
    event: row.event,
    plan_id: row.plan_id,
    title: row.title,
    source: row.source,
    actor_id: row.actor_id,
    actor_role: row.actor_role,
    actor_email: row.actor_email,
    step_count: row.step_count,
    objects,
    auto: row.auto,
  };
}

export function createAgentActionLogReader(): AgentActionLogReader {
  return {
    async list(tx, query): Promise<Page<ActionLogEntry>> {
      const scoped = asScopedTx(tx);
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`,
        );
      }
      const params: unknown[] = [scoped.tenantId];
      let cursorWhere = '';
      if (query.cursor !== undefined) {
        const position = decodeCursor(query.cursor);
        params.push(position.createdAt, position.id);
        cursorWhere = ` AND (e.at, e.id) < ($${params.length - 1}::timestamptz, $${params.length}::text)`;
      }
      params.push(limit + 1);

      const { rows } = await scoped.client.query<ActionRow>(
        `WITH events AS (
           SELECT p.id::text || ':proposed' AS id, p.created_at AS at, 'proposed' AS event,
                  p.id AS plan_id, p.tenant_id, p.title, p.source, p.auto,
                  p.principal_id AS actor_id, jsonb_array_length(p.steps) AS step_count,
                  NULL::uuid AS execution_id
           FROM public.agent_plans p
           UNION ALL
           SELECT p.id::text || ':executed', COALESCE(e.finished_at, e.started_at), 'executed',
                  p.id, p.tenant_id, p.title, p.source, p.auto,
                  p.decided_by, jsonb_array_length(p.steps), e.id
           FROM public.agent_executions e
           JOIN public.agent_plans p ON p.tenant_id = e.tenant_id AND p.id = e.plan_id
           WHERE e.state = 'DONE'
           UNION ALL
           SELECT p.id::text || ':failed', COALESCE(e.finished_at, e.started_at), 'failed',
                  p.id, p.tenant_id, p.title, p.source, p.auto,
                  p.decided_by, jsonb_array_length(p.steps), e.id
           FROM public.agent_executions e
           JOIN public.agent_plans p ON p.tenant_id = e.tenant_id AND p.id = e.plan_id
           WHERE e.state = 'FAILED'
           UNION ALL
           SELECT p.id::text || ':rejected', p.decided_at, 'rejected',
                  p.id, p.tenant_id, p.title, p.source, p.auto,
                  p.decided_by, jsonb_array_length(p.steps), NULL::uuid
           FROM public.agent_plans p
           WHERE p.state = 'REJECTED' AND p.decided_at IS NOT NULL
           UNION ALL
           SELECT p.id::text || ':undone', e.undone_at, 'undone',
                  p.id, p.tenant_id, p.title, p.source, p.auto,
                  e.undone_by, jsonb_array_length(p.steps), e.id
           FROM public.agent_executions e
           JOIN public.agent_plans p ON p.tenant_id = e.tenant_id AND p.id = e.plan_id
           WHERE e.undone_at IS NOT NULL
         )
         SELECT e.id, e.at, e.event, e.plan_id, e.title, e.source, e.actor_id,
                e.step_count, e.auto,
                to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_us,
                role.role_name AS actor_role,
                (SELECT i.email_normalized FROM public.workspace_invitations i
                 WHERE i.tenant_id = $1 AND i.accepted_by = e.actor_id
                 ORDER BY i.accepted_at DESC LIMIT 1) AS actor_email,
                COALESCE(objs.objects, '[]'::jsonb) AS objects
         FROM events e
         LEFT JOIN LATERAL (
           SELECT r.name AS role_name
           FROM public.memberships m
           JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
           WHERE m.tenant_id = e.tenant_id AND m.principal_id = e.actor_id
           ORDER BY r.name
           LIMIT 1
         ) role ON true
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(o.obj ORDER BY o.step_number) AS objects
           FROM (
             SELECT st.step_number,
                    jsonb_build_object('id', st.result ->> 'object_id', 'step', st.capability) AS obj
             FROM public.agent_execution_steps st
             WHERE e.event = 'executed'
               AND st.execution_id = e.execution_id
               AND (st.result ->> 'object_id') IS NOT NULL
             ORDER BY st.step_number
             LIMIT 5
           ) o
         ) objs ON true
         WHERE TRUE${cursorWhere}
         ORDER BY e.at DESC, e.id DESC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(toActionEntry);
      const lastRow = pageRows[pageRows.length - 1];
      return {
        items,
        nextCursor:
          hasMore && lastRow !== undefined
            ? encodeCursor({ createdAt: lastRow.at_us, id: lastRow.id })
            : null,
      };
    },
  };
}

interface PersonRow {
  principal_id: string;
  role: string;
  email: string | null;
  actions: number;
  last_active_at: Date | string | null;
}

interface AgentCountsRow {
  pending: number;
  proposed: number;
  executed: number;
  failed: number;
  rejected: number;
}

interface NamedCountsRow {
  running: number;
  completed: number;
  failed: number;
}

interface RecordCountsRow {
  created: number;
  updated: number;
  archived: number;
}

interface RecentRow {
  at: Date | string;
  actor_id: string | null;
  capability: string;
  target_type: string;
  outcome: string;
}

export function createManagementReader(): ManagementReader {
  return {
    async summary(tx, days): Promise<ManagementSummary> {
      const scoped = asScopedTx(tx);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new DomainError('VALIDATION_ERROR', 'days must be an integer between 1 and 90');
      }
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const client = scoped.client;

      // Every member appears, including people with no audited action in the
      // window. One row per principal: after M11a a person has one membership.
      const { rows: peopleRows } = await client.query<PersonRow>(
        `WITH member AS (
           SELECT DISTINCT ON (m.principal_id)
                  m.tenant_id, m.principal_id, r.name AS role
           FROM public.memberships m
           JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
           ORDER BY m.principal_id, r.name
         )
         SELECT mem.principal_id, mem.role,
                (SELECT i.email_normalized FROM public.workspace_invitations i
                 WHERE i.tenant_id = mem.tenant_id AND i.accepted_by = mem.principal_id
                 ORDER BY i.accepted_at DESC LIMIT 1) AS email,
                COALESCE(a.actions, 0)::int AS actions,
                a.last_active_at
         FROM member mem
         JOIN public.principals p ON p.tenant_id = mem.tenant_id AND p.id = mem.principal_id
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS actions, max(e.created_at) AS last_active_at
           FROM public.audit_events e
           WHERE e.tenant_id = mem.tenant_id
             AND e.actor_id = mem.principal_id
             AND e.created_at >= $1::timestamptz
         ) a ON true
         ORDER BY p.created_at ASC, mem.principal_id ASC`,
        [since],
      );

      const { rows: agentRows } = await client.query<AgentCountsRow>(
        `SELECT
           count(*) FILTER (WHERE state = 'PROPOSED' AND expires_at > now())::int AS pending,
           count(*) FILTER (WHERE created_at >= $1::timestamptz)::int AS proposed,
           count(*) FILTER (WHERE decided_at >= $1::timestamptz AND state IN ('DONE', 'UNDONE'))::int AS executed,
           count(*) FILTER (WHERE decided_at >= $1::timestamptz AND state = 'FAILED')::int AS failed,
           count(*) FILTER (WHERE decided_at >= $1::timestamptz AND state = 'REJECTED')::int AS rejected
         FROM public.agent_plans`,
        [since],
      );

      const { rows: autoRows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM public.agent_execution_steps st
         JOIN public.agent_executions e
           ON e.tenant_id = st.tenant_id AND e.id = st.execution_id
         JOIN public.agent_plans p
           ON p.tenant_id = e.tenant_id AND p.id = e.plan_id
         WHERE p.auto AND e.state = 'DONE' AND e.finished_at >= $1::timestamptz`,
        [since],
      );

      const { rows: importRows } = await client.query<NamedCountsRow>(
        `SELECT
           count(*) FILTER (WHERE state NOT IN ('COMPLETE', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW'))::int AS running,
           count(*) FILTER (WHERE state = 'COMPLETE')::int AS completed,
           count(*) FILTER (WHERE state = 'FAILED')::int AS failed
         FROM public.import_jobs
         WHERE updated_at >= $1::timestamptz`,
        [since],
      );

      const { rows: recordRows } = await client.query<RecordCountsRow>(
        `SELECT
           count(*) FILTER (WHERE capability = 'object:create')::int AS created,
           count(*) FILTER (WHERE capability = 'object:update')::int AS updated,
           count(*) FILTER (WHERE capability = 'object:archive')::int AS archived
         FROM public.audit_events
         WHERE created_at >= $1::timestamptz
           AND capability IN ('object:create', 'object:update', 'object:archive')
           AND outcome = 'success'`,
        [since],
      );

      const { rows: recentRows } = await client.query<RecentRow>(
        `SELECT created_at AS at, actor_id, capability, target_type, outcome
         FROM public.audit_events
         ORDER BY created_at DESC, id DESC
         LIMIT 20`,
      );

      const agent = agentRows[0] ?? { pending: 0, proposed: 0, executed: 0, failed: 0, rejected: 0 };
      const imports = importRows[0] ?? { running: 0, completed: 0, failed: 0 };
      const records = recordRows[0] ?? { created: 0, updated: 0, archived: 0 };
      return {
        since,
        days,
        people: peopleRows.map((row) => ({
          principal_id: row.principal_id,
          role: row.role,
          email: row.email,
          actions: row.actions,
          last_active_at: isoOrNull(row.last_active_at),
        })),
        agent: {
          pending: agent.pending,
          proposed: agent.proposed,
          executed: agent.executed,
          failed: agent.failed,
          rejected: agent.rejected,
          auto_steps: autoRows[0]?.n ?? 0,
        },
        imports,
        records,
        recent: recentRows.map((row) => ({
          at: iso(row.at),
          actor_id: row.actor_id,
          capability: row.capability,
          target_type: row.target_type,
          outcome: row.outcome,
        })),
      };
    },
  };
}
