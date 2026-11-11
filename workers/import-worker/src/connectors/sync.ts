import { createHash, randomUUID } from 'node:crypto';

import type {
  ArtifactStore,
  Capability,
  ConnectorProvider,
  ConnectorRepository,
  ConnectorSecrets,
  ConnectorSyncQueue,
  ConnectorSyncRun,
  ImportJobMetadata,
  ImportQueue,
  ImportRepository,
  TenantContext,
  UnitOfWork,
  Uuid,
} from '@bc/contracts';
import { openSecret, parseSecretKey, sealSecret, type SecretPurpose } from '@bc/domain/secrets';
import {
  ConnectorError,
  toExportCsv,
  type ApiRow,
  type ExportLookups,
  type ImportLimits,
  type ProviderRuntime,
} from '@bc/migration-core';

// Connector sync worker (CONTRACTS m11c section 3). Pulls one provider's
// tables, writes each non-empty table as a CSV in the provider's own export
// layout, stores it as a source artifact and creates one normal import per
// file, exactly like POST /v1/imports then complete-upload. Tokens are opened
// with BC_SECRET_KEY and refreshed when near expiry. The loop never logs
// tokens, codes, provider bodies or row values; run errors are fixed plain
// sentences.

// CONTRACTS names the sealing purpose connector_token. packages/domain does
// not list it in SecretPurpose yet (mail sent to the orchestrator); the cast
// keeps the AAD string identical once the union is widened, matching the
// workaround api13 uses in connector-routes.ts.
const TOKEN_PURPOSE = 'connector_token' as unknown as SecretPurpose;

const REFRESH_WINDOW_MS = 2 * 60 * 1000;
const RETRY_DELAYS_SECS = [60, 300, 900] as const;

const ACCOUNT_ERROR_MESSAGE = 'The provider rejected the saved connection. Reconnect it.';
const RETRY_EXHAUSTED_MESSAGE = 'The provider could not be reached after several tries. Try again later.';
const GENERIC_FAILURE_MESSAGE = 'The sync could not finish. Try again later.';
const SECRETS_UNREADABLE_MESSAGE = 'The saved connection could not be read. Reconnect it.';
const SECRETS_MISSING_MESSAGE = 'The saved connection is not available. Reconnect it.';

export interface ConnectorSyncDb {
  uow: UnitOfWork;
  imports: ImportRepository;
  queue: ImportQueue;
  connectors: ConnectorRepository;
  connectorQueue: ConnectorSyncQueue;
}

export interface ConnectorSyncClaim {
  run_id: Uuid;
  tenant_id: Uuid;
  principal_id: Uuid;
  attempts: number;
}

export interface ConnectorSyncDeps {
  db: ConnectorSyncDb;
  store: ArtifactStore;
  limits: ImportLimits;
  /** Raw BC_SECRET_KEY value (32 bytes, base64). */
  secretKey: string;
  providers: Record<ConnectorProvider, ProviderRuntime>;
  fetch?: typeof fetch;
  /** Milliseconds since epoch; injectable for tests. */
  now?: () => number;
  logger?: (event: Record<string, unknown>) => void;
}

export type ConnectorSyncOutcome = 'done' | 'retry' | 'failed' | 'skipped';

interface OpenTokens {
  accessToken: string;
  refreshToken: string | null;
  apiBase: string | null;
  tokenExpiresAt: string | null;
}

function tenantContext(claim: ConnectorSyncClaim): TenantContext {
  return {
    tenantId: claim.tenant_id,
    principalId: claim.principal_id,
    requestId: `connector-sync-${claim.run_id}`,
    capabilities: new Set<Capability>(),
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function mergeLookups(base: ExportLookups, extra: ExportLookups | undefined): ExportLookups {
  if (extra === undefined) return base;
  return {
    persons: extra.persons ?? base.persons,
    organizations: extra.organizations ?? base.organizations,
    stages: extra.stages ?? base.stages,
  };
}

// Pulls every page of one table. Stops with a row_limit error once the table
// passes the configured cap.
async function collectRows(
  rows: AsyncIterable<ApiRow>,
  maxRows: number,
  table: string,
): Promise<ApiRow[]> {
  const out: ApiRow[] = [];
  for await (const row of rows) {
    out.push(row);
    if (out.length > maxRows) {
      throw new ConnectorError(
        'row_limit',
        `The provider returned more than ${maxRows} rows for ${table}.`,
      );
    }
  }
  return out;
}

function errorSentence(error: unknown): string {
  if (error instanceof ConnectorError) {
    // ConnectorError messages are authored here and never carry provider
    // bodies, tokens or row values.
    return error.message.slice(0, 200);
  }
  return GENERIC_FAILURE_MESSAGE;
}

/**
 * Runs one claimed connector sync to a terminal or retryable outcome.
 * Queue bookkeeping (done/retry) happens inside; the loop only schedules.
 */
export async function runConnectorSync(
  deps: ConnectorSyncDeps,
  claim: ConnectorSyncClaim,
): Promise<ConnectorSyncOutcome> {
  const log = deps.logger ?? (() => undefined);
  const emit = (
    level: 'info' | 'warn' | 'error',
    msg: string,
    extra: Record<string, unknown> = {},
  ): void => {
    try {
      log({ level, msg, run_id: claim.run_id, tenant_id: claim.tenant_id, ...extra });
    } catch {
      // Logging must never break a sync.
    }
  };

  const ctx = tenantContext(claim);
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetch ?? fetch;
  const tables: ConnectorSyncRun['tables'] = {};

  const finishFailed = async (input: {
    error: string;
    accountError?: boolean;
  }): Promise<void> => {
    try {
      await deps.db.uow.withTenant(ctx, async (tx) => {
        await deps.db.connectors.finishRun(tx, claim.run_id, {
          state: 'FAILED',
          tables,
          error: input.error.slice(0, 200),
          ...(input.accountError === true ? { account_error: true } : {}),
        });
      });
    } catch {
      // A stuck RUNNING run blocks new syncs until it is looked at, which is
      // the safe direction.
    }
  };

  const queueDone = async (): Promise<void> => {
    try {
      await deps.db.connectorQueue.done(claim.run_id);
    } catch {
      // The locked row becomes claimable again when its lease expires.
    }
  };

  const failNow = async (input: {
    error: string;
    accountError?: boolean;
  }): Promise<ConnectorSyncOutcome> => {
    await finishFailed(input);
    await queueDone();
    emit('error', 'connector sync failed', { error: input.error });
    return 'failed';
  };

  // CONTRACTS: retryable provider failures retry the queue row after 60,
  // 300 and 900 seconds; the fourth failure ends the run FAILED.
  const retryOrFail = async (error: unknown): Promise<ConnectorSyncOutcome> => {
    if (claim.attempts <= RETRY_DELAYS_SECS.length) {
      const delay =
        RETRY_DELAYS_SECS[claim.attempts - 1] ??
        RETRY_DELAYS_SECS[RETRY_DELAYS_SECS.length - 1]!;
      try {
        await deps.db.connectorQueue.retry(claim.run_id, delay);
      } catch {
        // The locked row becomes claimable again when its lease expires.
      }
      emit('warn', 'connector sync will retry', { error: errorSentence(error) });
      return 'retry';
    }
    return failNow({ error: RETRY_EXHAUSTED_MESSAGE });
  };

  // Resolve or start the run. A RUNNING run means a previous attempt died or
  // is waiting on a retry; resume it instead of starting a second run.
  const run = await deps.db.uow.withTenant(ctx, async (tx) => {
    const existing = await deps.db.connectors.getRun(tx, claim.run_id);
    if (existing === null || existing.state === 'DONE' || existing.state === 'FAILED') {
      return existing;
    }
    if (existing.state === 'QUEUED') {
      return deps.db.connectors.startRun(tx, claim.run_id);
    }
    return existing;
  });
  if (run === null || run.state === 'DONE' || run.state === 'FAILED') {
    await queueDone();
    return 'skipped';
  }

  const providerId = run.provider;
  const runtime = deps.providers[providerId];
  emit('info', 'connector sync started', { provider: providerId });

  try {
    if (
      runtime === undefined ||
      !runtime.configured ||
      runtime.clientId === null ||
      runtime.clientSecret === null
    ) {
      throw new ConnectorError('bad_response', 'This connector is not configured on the server.');
    }
    const provider = runtime.definition;
    const secretKey = parseSecretKey(deps.secretKey);
    if (secretKey === null) {
      throw new ConnectorError('bad_response', 'Secret storage is not set up on this server.');
    }

    const stored = await deps.db.uow.withTenant(ctx, (tx) =>
      deps.db.connectors.getSecrets(tx, providerId),
    );
    if (stored === null) {
      return failNow({ error: SECRETS_MISSING_MESSAGE });
    }

    // Open the sealed tokens. A tampered or foreign value fails here, before
    // any provider call, and is reported as a plain failure.
    let tokens: OpenTokens;
    try {
      tokens = {
        accessToken: openSecret(
          secretKey,
          claim.tenant_id,
          TOKEN_PURPOSE,
          stored.access_token_sealed,
        ),
        refreshToken:
          stored.refresh_token_sealed === null
            ? null
            : openSecret(secretKey, claim.tenant_id, TOKEN_PURPOSE, stored.refresh_token_sealed),
        apiBase: stored.api_base ?? provider.endpoints.apiBaseUrl,
        tokenExpiresAt: stored.token_expires_at,
      };
    } catch {
      return failNow({ error: SECRETS_UNREADABLE_MESSAGE });
    }

    let refreshed = false;

    const refreshTokens = async (force: boolean): Promise<void> => {
      const expiresMs = tokens.tokenExpiresAt === null ? null : Date.parse(tokens.tokenExpiresAt);
      const due =
        expiresMs !== null && (Number.isNaN(expiresMs) || expiresMs - now() < REFRESH_WINDOW_MS);
      if (!due && !force) return;
      if (tokens.refreshToken === null) {
        if (force) throw new ConnectorError('unauthorized', ACCOUNT_ERROR_MESSAGE);
        return;
      }
      const fresh = await provider.refresh(fetchImpl, {
        refreshToken: tokens.refreshToken,
        clientId: runtime.clientId!,
        clientSecret: runtime.clientSecret!,
        apiBase: tokens.apiBase,
      });
      const next: ConnectorSecrets = {
        access_token_sealed: sealSecret(
          secretKey,
          claim.tenant_id,
          TOKEN_PURPOSE,
          fresh.access_token,
        ),
        refresh_token_sealed:
          fresh.refresh_token === null
            ? stored.refresh_token_sealed
            : sealSecret(secretKey, claim.tenant_id, TOKEN_PURPOSE, fresh.refresh_token),
        token_expires_at:
          fresh.expires_in === null
            ? tokens.tokenExpiresAt
            : new Date(now() + fresh.expires_in * 1000).toISOString(),
        api_base: fresh.api_base ?? tokens.apiBase,
      };
      await deps.db.uow.withTenant(ctx, (tx) =>
        deps.db.connectors.updateSecrets(tx, providerId, next),
      );
      tokens = {
        accessToken: fresh.access_token,
        refreshToken:
          fresh.refresh_token === null ? tokens.refreshToken : fresh.refresh_token,
        apiBase: next.api_base,
        tokenExpiresAt: next.token_expires_at,
      };
      refreshed = true;
    };

    // One forced refresh and one retry when the provider answers 401. A
    // second 401, or a failed refresh, ends the run as an account error.
    const withAuthRetry = async <T>(
      work: (accessToken: string, apiBase: string | null) => Promise<T>,
    ): Promise<T> => {
      try {
        return await work(tokens.accessToken, tokens.apiBase);
      } catch (error) {
        const unauthorized = error instanceof ConnectorError && error.kind === 'unauthorized';
        if (!unauthorized || refreshed) throw error;
        refreshed = true;
        await refreshTokens(true);
        return work(tokens.accessToken, tokens.apiBase);
      }
    };

    // Scheduled refresh before any pull when the token is near expiry.
    await refreshTokens(false);

    let providerLookups: ExportLookups | null = null;
    const ensureLookups = async (): Promise<ExportLookups> => {
      if (provider.loadLookups === undefined) return {};
      if (providerLookups === null) {
        providerLookups = await withAuthRetry((accessToken, apiBase) =>
          provider.loadLookups!({ fetch: fetchImpl, accessToken, apiBase }),
        );
      }
      return providerLookups;
    };

    let lookups: ExportLookups = {};
    const utcDate = new Date(now()).toISOString().slice(0, 10);

    for (const table of provider.tables) {
      const apiRows = await withAuthRetry((accessToken, apiBase) =>
        collectRows(
          provider.listTable({ fetch: fetchImpl, accessToken, apiBase }, table.key),
          deps.limits.maxRows,
          table.key,
        ),
      );
      if (apiRows.length === 0) {
        tables[table.key] = { rows: 0, import_id: null };
        continue;
      }
      lookups = mergeLookups(lookups, provider.collectLookups?.(table.key, apiRows));
      const exportLookups = mergeLookups(lookups, await ensureLookups());
      const csv = toExportCsv(providerId, table.key, apiRows, exportLookups);
      const bytes = new TextEncoder().encode(csv);
      const importId = await createConnectorImport(
        deps,
        ctx,
        claim,
        providerId,
        table.key,
        bytes,
        utcDate,
      );
      tables[table.key] = { rows: apiRows.length, import_id: importId };
      emit('info', 'connector table exported', {
        provider: providerId,
        table: table.key,
        rows: apiRows.length,
      });
    }

    await deps.db.uow.withTenant(ctx, async (tx) => {
      await deps.db.connectors.finishRun(tx, claim.run_id, { state: 'DONE', tables });
    });
    await queueDone();
    emit('info', 'connector sync finished', { provider: providerId });
    return 'done';
  } catch (error) {
    if (error instanceof ConnectorError && error.kind === 'unauthorized') {
      return failNow({ error: ACCOUNT_ERROR_MESSAGE, accountError: true });
    }
    const retryable =
      !(error instanceof ConnectorError) ||
      error.kind === 'rate_limited' ||
      error.kind === 'server_error' ||
      error.kind === 'network';
    if (retryable) {
      return retryOrFail(error);
    }
    return failNow({ error: errorSentence(error) });
  }
}

// Creates one import for an exported table, mirroring POST /v1/imports then
// complete-upload: artifact + job + UPLOADING in one tenant transaction, the
// bytes go to the artifact store, then UPLOADED + a 'profile' queue item in a
// second transaction. The job metadata carries the connector name because
// ImportJobMetadata has no dedicated field for it.
async function createConnectorImport(
  deps: ConnectorSyncDeps,
  ctx: TenantContext,
  claim: ConnectorSyncClaim,
  provider: ConnectorProvider,
  table: string,
  bytes: Uint8Array,
  utcDate: string,
): Promise<Uuid> {
  const filename = `${provider}-${table}-${utcDate}.csv`;
  const sha256 = sha256Hex(bytes);
  const metadata: ImportJobMetadata & { connector: ConnectorProvider } = {
    correlation_id: `connector-${claim.run_id}`,
    connector: provider,
  };

  const created = await deps.db.uow.withTenant(ctx, async (tx) => {
    const artifact = await deps.db.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256,
      uploaded_by: claim.principal_id,
      filename,
      size_bytes: bytes.byteLength,
    });
    const job = await deps.db.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: claim.principal_id,
      metadata,
    });
    await deps.db.imports.transition(tx, job.id, {
      from: 'CREATED',
      to: 'UPLOADING',
      expectedRevision: job.job_revision,
      actor: claim.principal_id,
    });
    return { artifact, job };
  });

  await deps.store.put(created.artifact.storage_key, bytes);

  await deps.db.uow.withTenant(ctx, async (tx) => {
    const head = await deps.store.head(created.artifact.storage_key);
    if (head === null || head.size !== bytes.byteLength) {
      throw new ConnectorError('bad_response', 'The exported file could not be stored.');
    }
    const job = await deps.db.imports.getJob(tx, created.job.id);
    if (job === null) {
      throw new ConnectorError('bad_response', 'The import job disappeared.');
    }
    await deps.db.imports.transition(tx, job.id, {
      from: 'UPLOADING',
      to: 'UPLOADED',
      expectedRevision: job.job_revision,
      actor: claim.principal_id,
    });
    await deps.db.queue.enqueue(tx, {
      import_id: job.id,
      task: 'profile',
      principal_id: claim.principal_id,
      correlation_id: `connector-${claim.run_id}`,
    });
  });

  return created.job.id;
}
