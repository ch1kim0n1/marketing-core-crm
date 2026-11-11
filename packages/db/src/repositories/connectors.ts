import type { Pool, PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import { CONNECTOR_PROVIDERS } from '@bc/contracts';
import type {
  ConnectorAccount,
  ConnectorProvider,
  ConnectorRepository,
  ConnectorSecrets,
  ConnectorSyncQueue,
  ConnectorSyncRun,
  DiagnosticSnapshot,
  DiagnosticsRepository,
  ReadinessRaw,
} from '@bc/contracts';

import { appendAudit, asScopedTx } from '../tx.ts';

// M11c connectors and readiness (CONTRACTS section 2). A connector is a
// read-only puller: the worker exports provider data as files and feeds them
// through the normal import pipeline, so this repository only stores the
// connection, its sealed tokens, sync runs and the worker queue ids.
// getAccount, listAccounts and listRuns never select the sealed token columns;
// only getSecrets, updateSecrets and the callback path (consumeState +
// upsertAccount input) touch them.

const MAX_DISPLAY_NAME = 120;
const MAX_API_BASE = 200;
const MAX_ERROR = 200;
const MAX_RUNS_PAGE = 50;
const MAX_SNAPSHOTS_PAGE = 50;
const EXAMPLE_LIMIT = 5;
const STATE_SHA256_PATTERN = /^[a-f0-9]{64}$/;

const PROVIDER_SET: ReadonlySet<string> = new Set(CONNECTOR_PROVIDERS);

function requireProvider(provider: ConnectorProvider): void {
  if (!PROVIDER_SET.has(provider)) {
    throw new DomainError('VALIDATION_ERROR', 'Unknown connector provider');
  }
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

interface AccountRow {
  provider: ConnectorProvider;
  status: ConnectorAccount['status'];
  display_name: string | null;
  scopes: string[] | null;
  connected_by: string;
  connected_at: Date | string;
  last_sync_at: Date | string | null;
  last_sync_status: 'DONE' | 'FAILED' | null;
  last_error: string | null;
}

// Token columns are deliberately absent: account reads must never return them.
const ACCOUNT_COLUMNS =
  'provider, status, display_name, scopes, connected_by, connected_at, last_sync_at, last_sync_status, last_error';

const SECRETS_COLUMNS = 'access_token_sealed, refresh_token_sealed, token_expires_at, api_base';

interface SecretsRow {
  access_token_sealed: string | null;
  refresh_token_sealed: string | null;
  token_expires_at: Date | string | null;
  api_base: string | null;
}

function toSecrets(row: SecretsRow): ConnectorSecrets | null {
  if (row.access_token_sealed === null) return null;
  return {
    access_token_sealed: row.access_token_sealed,
    refresh_token_sealed: row.refresh_token_sealed,
    token_expires_at: isoOrNull(row.token_expires_at),
    api_base: row.api_base,
  };
}

function toAccount(row: AccountRow): ConnectorAccount {
  return {
    provider: row.provider,
    status: row.status,
    display_name: row.display_name,
    scopes: row.scopes ?? [],
    connected_by: row.connected_by,
    connected_at: iso(row.connected_at),
    last_sync_at: isoOrNull(row.last_sync_at),
    last_sync_status: row.last_sync_status,
    last_error: row.last_error,
  };
}

interface RunRow {
  id: string;
  provider: ConnectorProvider;
  state: ConnectorSyncRun['state'];
  requested_by: string;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  tables: ConnectorSyncRun['tables'];
  error: string | null;
}

const RUN_COLUMNS =
  'id, provider, state, requested_by, created_at, started_at, finished_at, tables, error';

function toRun(row: RunRow): ConnectorSyncRun {
  return {
    id: row.id,
    provider: row.provider,
    state: row.state,
    requested_by: row.requested_by,
    created_at: iso(row.created_at),
    started_at: isoOrNull(row.started_at),
    finished_at: isoOrNull(row.finished_at),
    tables: row.tables ?? {},
    error: row.error,
  };
}

function clipError(error: string | undefined): string | null {
  if (error === undefined) return null;
  return error.slice(0, MAX_ERROR);
}

export function createConnectorRepository(): ConnectorRepository {
  return {
    async getAccount(tx, provider) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      const { rows } = await scoped.client.query<AccountRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM public.connector_accounts WHERE provider = $1`,
        [provider],
      );
      const row = rows[0];
      return row === undefined ? null : toAccount(row);
    },

    async listAccounts(tx) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<AccountRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM public.connector_accounts
         ORDER BY provider ASC`,
      );
      return rows.map(toAccount);
    },

    async saveState(tx, input) {
      const scoped = asScopedTx(tx);
      requireProvider(input.provider);
      if (!STATE_SHA256_PATTERN.test(input.state_sha256)) {
        throw new DomainError('VALIDATION_ERROR', 'state_sha256 must be 64 lowercase hex characters');
      }
      if (Number.isNaN(Date.parse(input.expires_at))) {
        throw new DomainError('VALIDATION_ERROR', 'expires_at must be a valid timestamp');
      }
      await scoped.client.query(
        `INSERT INTO public.connector_oauth_states
           (state_sha256, tenant_id, principal_id, provider, expires_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)`,
        [input.state_sha256, scoped.tenantId, scoped.principalId, input.provider, input.expires_at],
      );
    },

    async consumeState(tx, stateSha256) {
      const scoped = asScopedTx(tx);
      // One statement binds the state to this tenant and principal, so a
      // replay, a foreign tenant or another person all get null.
      const { rows } = await scoped.client.query<{ provider: ConnectorProvider }>(
        `UPDATE public.connector_oauth_states
         SET used_at = now()
         WHERE state_sha256 = $1
           AND used_at IS NULL
           AND expires_at > now()
           AND tenant_id = $2
           AND principal_id = $3
         RETURNING provider`,
        [stateSha256, scoped.tenantId, scoped.principalId],
      );
      const row = rows[0];
      return row === undefined ? null : { provider: row.provider };
    },

    async upsertAccount(tx, provider, input) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      if (
        input.display_name !== null &&
        (typeof input.display_name !== 'string' || input.display_name.length > MAX_DISPLAY_NAME)
      ) {
        throw new DomainError('VALIDATION_ERROR', 'display_name must be 120 characters or fewer');
      }
      if (
        input.secrets.api_base !== null &&
        (typeof input.secrets.api_base !== 'string' || input.secrets.api_base.length > MAX_API_BASE)
      ) {
        throw new DomainError('VALIDATION_ERROR', 'api_base must be 200 characters or fewer');
      }
      const secrets = input.secrets;
      const { rows } = await scoped.client.query<AccountRow>(
        `INSERT INTO public.connector_accounts
           (tenant_id, provider, display_name, scopes,
            access_token_sealed, refresh_token_sealed, token_expires_at, api_base, connected_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9)
         ON CONFLICT (tenant_id, provider) DO UPDATE SET
           status = 'connected',
           display_name = EXCLUDED.display_name,
           scopes = EXCLUDED.scopes,
           access_token_sealed = EXCLUDED.access_token_sealed,
           refresh_token_sealed = EXCLUDED.refresh_token_sealed,
           token_expires_at = EXCLUDED.token_expires_at,
           api_base = EXCLUDED.api_base,
           connected_by = EXCLUDED.connected_by,
           connected_at = now(),
           last_sync_at = NULL,
           last_sync_status = NULL,
           last_error = NULL
         RETURNING ${ACCOUNT_COLUMNS}`,
        [
          scoped.tenantId,
          provider,
          input.display_name,
          input.scopes,
          secrets.access_token_sealed,
          secrets.refresh_token_sealed,
          secrets.token_expires_at,
          secrets.api_base,
          scoped.principalId,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Connector account upsert returned no row');
      const account = toAccount(row);
      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'connector_account',
        outcome: 'connected',
        after: { provider, status: 'connected' },
      });
      return account;
    },

    async disconnect(tx, provider) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      const client = scoped.client;
      // Lock the row and read the sealed tokens before clearing them; the
      // caller revokes them at the provider best effort.
      const { rows } = await client.query<SecretsRow>(
        `SELECT ${SECRETS_COLUMNS} FROM public.connector_accounts
         WHERE provider = $1 FOR UPDATE`,
        [provider],
      );
      const before = rows[0];
      if (before === undefined) return null;
      await client.query(
        `UPDATE public.connector_accounts
         SET status = 'disconnected',
             access_token_sealed = NULL,
             refresh_token_sealed = NULL,
             token_expires_at = NULL,
             api_base = NULL
         WHERE provider = $1`,
        [provider],
      );
      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'connector_account',
        outcome: 'disconnected',
        after: { provider, status: 'disconnected' },
      });
      return toSecrets(before);
    },

    async getSecrets(tx, provider) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      const { rows } = await scoped.client.query<SecretsRow>(
        `SELECT ${SECRETS_COLUMNS} FROM public.connector_accounts
         WHERE provider = $1 AND status <> 'disconnected' AND access_token_sealed IS NOT NULL`,
        [provider],
      );
      const row = rows[0];
      return row === undefined ? null : toSecrets(row);
    },

    async updateSecrets(tx, provider, secrets) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      const { rowCount } = await scoped.client.query(
        `UPDATE public.connector_accounts
         SET access_token_sealed = $2,
             refresh_token_sealed = $3,
             token_expires_at = $4::timestamptz,
             api_base = $5
         WHERE provider = $1 AND status <> 'disconnected'`,
        [
          provider,
          secrets.access_token_sealed,
          secrets.refresh_token_sealed,
          secrets.token_expires_at,
          secrets.api_base,
        ],
      );
      if (rowCount === 0) {
        throw new DomainError('NOT_FOUND', 'Connector account not found');
      }
    },

    async createRun(tx, provider) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      const client = scoped.client;
      // The account row lock serializes run creation per provider, so the
      // active-run check below cannot race; the partial unique index is the
      // backstop.
      const { rows: accounts } = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM public.connector_accounts WHERE provider = $1 FOR UPDATE',
        [provider],
      );
      const account = accounts[0];
      if (account === undefined || account.status !== 'connected') {
        throw new DomainError('NOT_FOUND', 'Connector account not found');
      }
      const { rows: active } = await client.query(
        `SELECT 1 FROM public.connector_sync_runs
         WHERE account_id = $1 AND state IN ('QUEUED', 'RUNNING') LIMIT 1`,
        [account.id],
      );
      if (active.length > 0) {
        throw new DomainError('CONFLICT', 'A sync is already running for this connector');
      }
      const { rows } = await client.query<RunRow>(
        `INSERT INTO public.connector_sync_runs
           (tenant_id, account_id, provider, requested_by)
         VALUES ($1, $2, $3, $4)
         RETURNING ${RUN_COLUMNS}`,
        [scoped.tenantId, account.id, provider, scoped.principalId],
      );
      const run = rows[0];
      if (run === undefined) throw new Error('Connector sync run insert returned no row');
      await client.query(
        `INSERT INTO worker_private.connector_queue (run_id, tenant_id, principal_id)
         VALUES ($1, $2, $3)`,
        [run.id, scoped.tenantId, scoped.principalId],
      );
      const record = toRun(run);
      await appendAudit(scoped, {
        capability: 'import:create',
        targetType: 'connector_sync',
        targetId: record.id,
        outcome: 'queued',
        after: { provider, state: 'QUEUED' },
      });
      return record;
    },

    async listRuns(tx, provider, limit) {
      const scoped = asScopedTx(tx);
      requireProvider(provider);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUNS_PAGE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_RUNS_PAGE}`,
        );
      }
      const { rows } = await scoped.client.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM public.connector_sync_runs
         WHERE provider = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [provider, limit],
      );
      return rows.map(toRun);
    },

    async getRun(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM public.connector_sync_runs WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : toRun(row);
    },

    async startRun(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<RunRow>(
        `UPDATE public.connector_sync_runs
         SET state = 'RUNNING', started_at = now()
         WHERE id = $1 AND state = 'QUEUED'
         RETURNING ${RUN_COLUMNS}`,
        [id],
      );
      const row = rows[0];
      if (row !== undefined) return toRun(row);
      const { rows: existing } = await scoped.client.query<{ state: string }>(
        'SELECT state FROM public.connector_sync_runs WHERE id = $1',
        [id],
      );
      if (existing.length === 0) {
        throw new DomainError('NOT_FOUND', 'Connector sync run not found');
      }
      throw new DomainError('CONFLICT', 'Only a queued run can be started');
    },

    async finishRun(tx, id, input) {
      const scoped = asScopedTx(tx);
      if (input.state !== 'DONE' && input.state !== 'FAILED') {
        throw new DomainError('VALIDATION_ERROR', 'Run state must be DONE or FAILED');
      }
      const error = clipError(input.error);
      const client = scoped.client;
      const { rows } = await client.query<RunRow & { account_id: string }>(
        `UPDATE public.connector_sync_runs
         SET state = $2, finished_at = now(), tables = $3::jsonb, error = $4
         WHERE id = $1 AND state = 'RUNNING'
         RETURNING ${RUN_COLUMNS}, account_id`,
        [id, input.state, JSON.stringify(input.tables ?? {}), error],
      );
      const row = rows[0];
      if (row === undefined) {
        const { rows: existing } = await client.query<{ state: string }>(
          'SELECT state FROM public.connector_sync_runs WHERE id = $1',
          [id],
        );
        if (existing.length === 0) {
          throw new DomainError('NOT_FOUND', 'Connector sync run not found');
        }
        throw new DomainError('CONFLICT', 'Only a running run can be finished');
      }
      // DONE clears an earlier error status; account_error marks the saved
      // connection as rejected so the next connect is required.
      await client.query(
        `UPDATE public.connector_accounts
         SET last_sync_at = now(),
             last_sync_status = $2,
             last_error = $3,
             status = CASE
               WHEN $4::boolean THEN 'error'
               WHEN $2 = 'DONE' THEN 'connected'
               ELSE status
             END
         WHERE id = $1`,
        [row.account_id, input.state, error, input.account_error === true],
      );
      return toRun(row);
    },
  };
}

interface QueueClaimRow {
  run_id: string;
  tenant_id: string;
  principal_id: string;
  attempts: number;
}

// Cross-tenant worker queue, same claim pattern as the webhook dispatcher.
// The pool connects as bc_runtime, which holds the worker_private grant.
export function createConnectorSyncQueue(pool: Pool): ConnectorSyncQueue {
  return {
    async claim(limit, lockSecs) {
      const { rows } = await pool.query<QueueClaimRow>(
        `UPDATE worker_private.connector_queue
         SET locked_until = now() + ($2 * interval '1 second'),
             attempts = attempts + 1
         WHERE run_id IN (
           SELECT run_id FROM worker_private.connector_queue
           WHERE available_at <= now()
             AND (locked_until IS NULL OR locked_until < now())
           ORDER BY available_at, run_id
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING run_id, tenant_id, principal_id, attempts`,
        [limit, lockSecs],
      );
      return rows.map((row) => ({
        run_id: row.run_id,
        tenant_id: row.tenant_id,
        principal_id: row.principal_id,
        attempts: row.attempts,
      }));
    },

    async done(runId) {
      await pool.query('DELETE FROM worker_private.connector_queue WHERE run_id = $1', [runId]);
    },

    async retry(runId, retryAfterSecs) {
      await pool.query(
        `UPDATE worker_private.connector_queue
         SET available_at = now() + ($2 * interval '1 second'), locked_until = NULL
         WHERE run_id = $1`,
        [runId, retryAfterSecs],
      );
    },
  };
}

interface TypeStagesRow {
  stages: unknown;
}

interface ContactsRow {
  total: number;
  with_name: number;
  with_email: number;
  valid_email: number;
  ready_for_questions: number;
  with_company: number;
  duplicate_email_rows: number;
}

interface DealsRow {
  total: number;
  open: number;
  open_with_amount: number;
  open_with_close_date: number;
  open_stale_30d: number;
  with_contact: number;
  ready_for_questions: number;
}

interface KeyCountRow {
  key: string;
  total: number;
  touched: number;
}

interface WorkspaceStatsRow {
  members_total: number;
  owners: number;
  managers: number;
  invitations_expired: number;
  api_keys_idle: number;
  plans_waiting: number;
  ai_enabled: boolean | null;
}

interface ExampleRow {
  id: string;
  label: string;
}

// Field names come from the object types in tests/fixtures: contact name,
// email, phone, lifecycle_stage; company name, domain; deal title,
// amount_minor, currency, stage, expected_close. Archived objects
// (deleted_at) are excluded everywhere.
const CONTACT_FROM = `FROM public.objects o
  JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
  WHERE t.key = 'contact' AND o.deleted_at IS NULL`;

const DEAL_FROM = `FROM public.objects o
  JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
  WHERE t.key = 'deal' AND o.deleted_at IS NULL`;

const LABEL_EXPR = `COALESCE(
    NULLIF(btrim(COALESCE(o.data->>'name', '')), ''),
    NULLIF(btrim(COALESCE(o.data->>'title', '')), ''),
    NULLIF(btrim(COALESCE(o.data->>'email', '')), ''),
    'record ' || left(o.id::text, 8))`;

// stageExpr is a SQL text expression for the deal stage (already trimmed or
// raw, the helpers trim again where needed). A deal is open when its stage is
// empty or not final. Final means the tenant pipeline marks the stage won or
// lost (those keys arrive as $1) or the stage text matches /won|lost|closed/i.
function openDealExpr(stageExpr: string): string {
  return `(${stageExpr} = ''
    OR NOT (${stageExpr} = ANY($1::text[])
            OR ${stageExpr} ~* 'won|lost|closed'))`;
}

// amountExpr is a SQL text expression for amount_minor. The regex guard keeps
// a stray non-numeric value from failing the numeric cast.
function amountPositiveExpr(amountExpr: string): string {
  return `CASE WHEN ${amountExpr} ~ '^-?[0-9]+([.][0-9]+)?$'
    THEN (${amountExpr})::numeric > 0
    ELSE false END`;
}

// relationKey is one of the fixed fixture keys, never caller input.
function hasRelationExpr(relationKey: string, tenantCol: string, idCol: string): string {
  return `EXISTS (
    SELECT 1 FROM public.object_relations r
    JOIN public.relation_types rt ON rt.tenant_id = r.tenant_id AND rt.id = r.relation_type_id
    WHERE r.tenant_id = ${tenantCol} AND r.source_id = ${idCol}
      AND rt.key = '${relationKey}')`;
}

const DEAL_STAGE_EXPR = `btrim(COALESCE(o.data->>'stage', ''))`;
const DEAL_AMOUNT_EXPR = `o.data->>'amount_minor'`;

// The tenant pipeline is the oldest pipeline object, the same convention the
// CRM routes use. Only stages the pipeline explicitly marks won or lost are
// returned; the name pattern fallback lives in openDealExpr.
async function loadFinalStageKeys(client: PoolClient): Promise<string[]> {
  const { rows } = await client.query<TypeStagesRow>(
    `SELECT o.data->'stages' AS stages
     FROM public.objects o
     JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
     WHERE t.key = 'pipeline' AND o.deleted_at IS NULL
     ORDER BY o.created_at ASC, o.id ASC
     LIMIT 1`,
  );
  const stages = rows[0]?.stages;
  if (!Array.isArray(stages)) return [];
  const keys: string[] = [];
  for (const stage of stages) {
    if (stage === null || typeof stage !== 'object' || Array.isArray(stage)) continue;
    const record = stage as Record<string, unknown>;
    const marked =
      record['won'] === true ||
      record['lost'] === true ||
      record['kind'] === 'won' ||
      record['kind'] === 'lost';
    if (marked && typeof record['key'] === 'string') keys.push(record['key']);
  }
  return keys;
}

async function collectExamples(
  client: PoolClient,
  finalStageKeys: string[],
  nowIso: string,
): Promise<ReadinessRaw['examples']> {
  const examples: ReadinessRaw['examples'] = {
    contacts_without_email: [],
    duplicate_emails: [],
    deals_without_amount: [],
    stale_deals: [],
    contacts_without_company: [],
    deals_without_contact: [],
  };

  // The duplicated-email set is materialized once: an IN subquery carrying
  // GROUP BY would otherwise be re-planned per scanned row.
  const duplicateEmailsCte = `WITH dup_emails AS MATERIALIZED (
      SELECT lower(btrim(COALESCE(d.data->>'email', ''))) AS email_l
      FROM public.objects d
      JOIN public.object_types dt ON dt.tenant_id = d.tenant_id AND dt.id = d.type_id
      WHERE dt.key = 'contact' AND d.deleted_at IS NULL
        AND btrim(COALESCE(d.data->>'email', '')) <> ''
      GROUP BY 1 HAVING count(*) >= 2
    )`;
  const contactQueries: Array<{
    key: 'contacts_without_email' | 'duplicate_emails' | 'contacts_without_company';
    where: string;
    prefix?: string;
  }> = [
    {
      key: 'contacts_without_email',
      where: `AND btrim(COALESCE(o.data->>'email', '')) = ''`,
    },
    {
      key: 'duplicate_emails',
      prefix: duplicateEmailsCte,
      where: `AND lower(btrim(COALESCE(o.data->>'email', ''))) IN (SELECT email_l FROM dup_emails)`,
    },
    {
      key: 'contacts_without_company',
      where: `AND NOT ${hasRelationExpr('contact_company', 'o.tenant_id', 'o.id')}`,
    },
  ];
  for (const query of contactQueries) {
    const { rows } = await client.query<ExampleRow>(
      `${query.prefix ?? ''}SELECT o.id, ${LABEL_EXPR} AS label ${CONTACT_FROM} ${query.where}
       ORDER BY o.updated_at DESC, o.id LIMIT ${EXAMPLE_LIMIT}`,
    );
    examples[query.key] = rows.map((row) => ({ id: row.id, label: row.label }));
  }

  const openExpr = openDealExpr(DEAL_STAGE_EXPR);
  const dealQueries: Array<{
    key: 'deals_without_amount' | 'stale_deals';
    where: string;
    params: unknown[];
  }> = [
    {
      key: 'deals_without_amount',
      where: `AND ${openExpr} AND NOT (${amountPositiveExpr(DEAL_AMOUNT_EXPR)})`,
      params: [finalStageKeys],
    },
    {
      key: 'stale_deals',
      where: `AND ${openExpr}
        AND o.updated_at < $2::timestamptz - interval '30 days'`,
      params: [finalStageKeys, nowIso],
    },
  ];
  for (const query of dealQueries) {
    const { rows } = await client.query<ExampleRow>(
      `SELECT o.id, ${LABEL_EXPR} AS label ${DEAL_FROM} ${query.where}
       ORDER BY o.updated_at DESC, o.id LIMIT ${EXAMPLE_LIMIT}`,
      query.params,
    );
    examples[query.key] = rows.map((row) => ({ id: row.id, label: row.label }));
  }
  const { rows: noContact } = await client.query<ExampleRow>(
    `SELECT o.id, ${LABEL_EXPR} AS label ${DEAL_FROM}
     AND NOT ${hasRelationExpr('deal_contact', 'o.tenant_id', 'o.id')}
     ORDER BY o.updated_at DESC, o.id LIMIT ${EXAMPLE_LIMIT}`,
  );
  examples['deals_without_contact'] = noContact.map((row) => ({
    id: row.id,
    label: row.label,
  }));

  return examples;
}

export function createDiagnosticsRepository(): DiagnosticsRepository {
  return {
    async collect(tx, now): Promise<ReadinessRaw> {
      const scoped = asScopedTx(tx);
      const client = scoped.client;
      const nowIso = now.toISOString();
      const finalStageKeys = await loadFinalStageKeys(client);

      // One pass over the contact rows feeds every contact count, including
      // the duplicated-email count through a second aggregation of the same
      // materialized set.
      const { rows: contactRows } = await client.query<ContactsRow>(
        `WITH c AS (
           SELECT o.id, o.tenant_id,
                  btrim(COALESCE(o.data->>'name', '')) AS name_t,
                  btrim(COALESCE(o.data->>'email', '')) AS email_t,
                  lower(btrim(COALESCE(o.data->>'email', ''))) AS email_l,
                  o.data->>'email' AS email_raw
           ${CONTACT_FROM}
         ),
         dup AS (
           SELECT COALESCE(sum(cnt), 0)::int AS n
           FROM (
             SELECT count(*) AS cnt
             FROM c
             WHERE email_t <> ''
             GROUP BY email_l
             HAVING count(*) >= 2
           ) g
         ),
         agg AS (
           SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE name_t <> '')::int AS with_name,
                  count(*) FILTER (WHERE email_t <> '')::int AS with_email,
                  count(*) FILTER (WHERE email_raw ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$')::int AS valid_email,
                  count(*) FILTER (WHERE name_t <> '' AND email_t <> '')::int AS ready_for_questions,
                  count(*) FILTER (WHERE ${hasRelationExpr('contact_company', 'c.tenant_id', 'c.id')})::int AS with_company
           FROM c
         )
         SELECT agg.*, dup.n AS duplicate_email_rows
         FROM agg CROSS JOIN dup`,
      );
      const contacts = contactRows[0] ?? {
        total: 0,
        with_name: 0,
        with_email: 0,
        valid_email: 0,
        ready_for_questions: 0,
        with_company: 0,
        duplicate_email_rows: 0,
      };

      // The deals pass computes the open flag once per row, then every deal
      // count is a FILTER over it.
      const { rows: dealRows } = await client.query<DealsRow>(
        `WITH d AS (
           SELECT o.id, o.tenant_id, o.updated_at,
                  btrim(COALESCE(o.data->>'title', '')) AS title_t,
                  o.data->>'amount_minor' AS amount_raw,
                  btrim(COALESCE(o.data->>'expected_close', '')) AS close_t,
                  ${DEAL_STAGE_EXPR} AS stage_t
           ${DEAL_FROM}
         ),
         x AS (
           SELECT *,
                  (${openDealExpr('stage_t')}) AS is_open,
                  (${amountPositiveExpr('amount_raw')}) AS amount_pos
           FROM d
         )
         SELECT count(*)::int AS total,
                count(*) FILTER (WHERE is_open)::int AS open,
                count(*) FILTER (WHERE is_open AND amount_pos)::int AS open_with_amount,
                count(*) FILTER (WHERE is_open AND close_t <> '')::int AS open_with_close_date,
                count(*) FILTER (WHERE is_open
                  AND updated_at < $2::timestamptz - interval '30 days')::int AS open_stale_30d,
                count(*) FILTER (WHERE ${hasRelationExpr('deal_contact', 'x.tenant_id', 'x.id')})::int AS with_contact,
                count(*) FILTER (WHERE title_t <> ''
                  AND NULLIF(btrim(amount_raw), '') IS NOT NULL)::int
                  AS ready_for_questions
         FROM x`,
        [finalStageKeys, nowIso],
      );
      const deals = dealRows[0] ?? {
        total: 0,
        open: 0,
        open_with_amount: 0,
        open_with_close_date: 0,
        open_stale_30d: 0,
        with_contact: 0,
        ready_for_questions: 0,
      };
      const { rows: keyRows } = await client.query<KeyCountRow>(
        `SELECT t.key, count(*)::int AS total,
                count(*) FILTER (
                  WHERE o.updated_at >= $1::timestamptz - interval '90 days'
                )::int AS touched
         FROM public.objects o
         JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
         WHERE o.deleted_at IS NULL AND t.key IN ('contact', 'company', 'deal')
         GROUP BY t.key`,
        [nowIso],
      );
      let recordsTotal = 0;
      let recordsTouched = 0;
      for (const row of keyRows) {
        recordsTotal += row.total;
        recordsTouched += row.touched;
      }

      // One row for the workspace-level counts; each is a small indexed or
      // single-row lookup.
      const { rows: statsRows } = await client.query<WorkspaceStatsRow>(
        `SELECT
           (SELECT count(DISTINCT m.principal_id)::int
            FROM public.memberships m) AS members_total,
           (SELECT count(DISTINCT m.principal_id)::int
            FROM public.memberships m
            JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
            WHERE r.name = 'owner') AS owners,
           (SELECT count(DISTINCT m.principal_id)::int
            FROM public.memberships m
            JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
            WHERE r.name IN ('owner', 'admin')) AS managers,
           (SELECT count(*)::int FROM public.workspace_invitations
            WHERE accepted_at IS NULL AND revoked_at IS NULL
              AND expires_at < $1::timestamptz) AS invitations_expired,
           (SELECT count(*)::int FROM public.api_keys
            WHERE revoked_at IS NULL
              AND (last_used_at IS NULL
                   OR last_used_at < $1::timestamptz - interval '90 days')) AS api_keys_idle,
           (SELECT count(*)::int FROM public.agent_plans
            WHERE state = 'PROPOSED'
              AND created_at < $1::timestamptz - interval '3 days'
              AND expires_at > $1::timestamptz) AS plans_waiting,
           (SELECT ai_enabled FROM public.workspace_settings) AS ai_enabled`,
        [nowIso],
      );
      const stats = statsRows[0] ?? {
        members_total: 0,
        owners: 0,
        managers: 0,
        invitations_expired: 0,
        api_keys_idle: 0,
        plans_waiting: 0,
        ai_enabled: null,
      };
      const examples = await collectExamples(client, finalStageKeys, nowIso);

      return {
        contacts: {
          total: contacts.total,
          with_name: contacts.with_name,
          with_email: contacts.with_email,
          valid_email: contacts.valid_email,
          duplicate_email_rows: contacts.duplicate_email_rows,
          with_company: contacts.with_company,
          ready_for_questions: contacts.ready_for_questions,
        },
        deals: {
          total: deals.total,
          open: deals.open,
          open_with_amount: deals.open_with_amount,
          open_with_close_date: deals.open_with_close_date,
          open_stale_30d: deals.open_stale_30d,
          with_contact: deals.with_contact,
          ready_for_questions: deals.ready_for_questions,
        },
        records_total: recordsTotal,
        records_touched_90d: recordsTouched,
        members: {
          total: stats.members_total,
          owners: stats.owners,
          managers: stats.managers,
        },
        invitations_expired: stats.invitations_expired,
        api_keys_idle: stats.api_keys_idle,
        agent_plans_waiting_3d: stats.plans_waiting,
        ai_enabled: stats.ai_enabled ?? true,
        examples,
      };
    },

    async saveSnapshot(tx, input) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{
        id: string;
        created_at: Date | string;
        created_by: string;
        overall_level: number | null;
        areas: Record<string, number | null>;
      }>(
        `INSERT INTO public.diagnostic_snapshots (tenant_id, created_by, overall_level, areas)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id, created_at, created_by, overall_level, areas`,
        [scoped.tenantId, scoped.principalId, input.overall_level, JSON.stringify(input.areas)],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Diagnostic snapshot insert returned no row');
      const snapshot: DiagnosticSnapshot = {
        id: row.id,
        created_at: iso(row.created_at),
        created_by: row.created_by,
        overall_level: row.overall_level,
        areas: row.areas ?? {},
      };
      await appendAudit(scoped, {
        capability: 'audit:read',
        targetType: 'diagnostic_snapshot',
        targetId: snapshot.id,
        after: { overall_level: snapshot.overall_level },
      });
      return snapshot;
    },

    async listSnapshots(tx, limit) {
      const scoped = asScopedTx(tx);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SNAPSHOTS_PAGE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_SNAPSHOTS_PAGE}`,
        );
      }
      const { rows } = await scoped.client.query<{
        id: string;
        created_at: Date | string;
        created_by: string;
        overall_level: number | null;
        areas: Record<string, number | null>;
      }>(
        `SELECT id, created_at, created_by, overall_level, areas
         FROM public.diagnostic_snapshots
         ORDER BY created_at DESC, id DESC
         LIMIT $1`,
        [limit],
      );
      return rows.map((row) => ({
        id: row.id,
        created_at: iso(row.created_at),
        created_by: row.created_by,
        overall_level: row.overall_level,
        areas: row.areas ?? {},
      }));
    },
  };
}
