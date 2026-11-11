import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import {
  CONNECTOR_PROVIDERS,
  DomainError,
  type ConnectorAccount,
  type ConnectorProvider,
  type ConnectorSecrets,
  type ConnectorSyncRun,
  type TenantContext,
} from '@bc/contracts';
import { openSecret, sealSecret, type SecretPurpose } from '@bc/domain/secrets';

import type { ConnectorProviderPort, ConnectorTokenSet } from './connectors/ports.ts';
import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import {
  requireCapability,
  runRead,
  runWrite,
  tenantContext,
  type ApiDeps,
} from './routes.ts';
import { isPlainObject, validationFailed } from './validate.ts';

// M11c connector routes (contract v15, CONTRACTS section 3). Connect,
// callback and disconnect are workspace:admin and sign-in token only; sync
// and the runs list need import:create and accept API keys with write scope.
// The OAuth state is random, stored as sha256 only, single use and bound to
// the person who started the flow. Code, state and tokens are never logged
// (app.ts redacts req.body.code and req.body.state) and tokens are sealed
// with purpose connector_token before they reach the repository.
//
// CONTRACTS names sealSecret purpose 'connector_token' but SecretPurpose in
// @bc/domain does not list it yet and packages/domain is read-only for this
// lane, so the literal is cast. The AAD still binds tenant and purpose.
const CONNECTOR_TOKEN_PURPOSE = 'connector_token' as unknown as SecretPurpose;

const STATE_TTL_MS = 10 * 60 * 1000;
const REVOKE_TIMEOUT_MS = 5_000;
const RUNS_DEFAULT_LIMIT = 20;
const RUNS_MAX_LIMIT = 50;
// OpenAPI ConnectorCallback limits.
const CALLBACK_STATE_MIN = 20;
const CALLBACK_STATE_MAX = 200;
const CALLBACK_CODE_MAX = 2000;

const INVALID_LINK_MESSAGE = 'This connection link is not valid or has expired.';
const PROVIDER_REJECTED_MESSAGE = 'The provider did not accept the connection.';
const SIGN_IN_ONLY_MESSAGE = 'API keys cannot manage connectors.';

// Display names used only when the provider module is not wired; the real
// ProviderDefinition carries the name.
const PROVIDER_NAMES: Record<ConnectorProvider, string> = {
  hubspot: 'HubSpot',
  pipedrive: 'Pipedrive',
};

export function newConnectorState(): string {
  return randomBytes(32).toString('base64url');
}

export function connectorStateSha256(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex');
}

export function connectorRedirectUrl(deps: ApiDeps): string {
  const configured = deps.connectorConfig?.redirectUrl;
  if (configured !== undefined && configured !== '') return configured;
  const base = deps.webPublicUrl ?? 'http://localhost:3000';
  return `${base.endsWith('/') ? base.slice(0, -1) : base}/connect/callback`;
}

export function providerParam(params: unknown): ConnectorProvider {
  const record = isPlainObject(params) ? params : {};
  const value = record.provider;
  if (typeof value !== 'string' || !(CONNECTOR_PROVIDERS as readonly string[]).includes(value)) {
    validationFailed([{ path: 'provider', reason: 'invalid' }]);
  }
  return value as ConnectorProvider;
}

export interface ConnectorCallbackInput {
  readonly state: string;
  readonly code: string;
}

// The callback answers every state failure with the same 400 body, so the
// parser only rejects structurally broken requests; anything that parses is
// decided by consumeState.
export function parseConnectorCallback(body: unknown): ConnectorCallbackInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'state' && key !== 'code') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const state = body.state;
  if (
    typeof state !== 'string' ||
    state.length < CALLBACK_STATE_MIN ||
    state.length > CALLBACK_STATE_MAX
  ) {
    errors.push({ path: 'state', reason: state === undefined ? 'required' : 'invalid' });
  }
  const code = body.code;
  if (
    typeof code !== 'string' ||
    code.length < 1 ||
    code.length > CALLBACK_CODE_MAX
  ) {
    errors.push({ path: 'code', reason: code === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return { state: state as string, code: code as string };
}

function requireConnectorSignIn(ctx: TenantContext): void {
  if (ctx.keyScope !== undefined) {
    throw new DomainError('FORBIDDEN', SIGN_IN_ONLY_MESSAGE);
  }
}

function providerPort(deps: ApiDeps, provider: ConnectorProvider): ConnectorProviderPort | null {
  return deps.connectorProviders?.get(provider) ?? null;
}

function unavailable(what: string): never {
  throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', `${what} are unavailable`);
}

function secretKeyOrThrow(deps: ApiDeps): Buffer {
  const secretKey = deps.secretKey;
  if (secretKey === undefined || secretKey === null) {
    throw new DomainError('NOT_CONFIGURED', 'Secret storage is not set up on this server.');
  }
  return secretKey;
}

function parseRunsLimit(raw: unknown): number {
  if (raw === undefined) return RUNS_DEFAULT_LIMIT;
  const value = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > RUNS_MAX_LIMIT) {
    validationFailed([{ path: 'limit', reason: 'must be an integer between 1 and 50' }]);
  }
  return value;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

// Best-effort revoke at the provider after the local tokens are cleared.
// Opens the sealed tokens first; any failure answers false, never throws.
async function revokeAtProvider(
  deps: ApiDeps,
  provider: ConnectorProvider,
  secrets: ConnectorSecrets,
  secretKey: Buffer,
  tenantId: string,
): Promise<boolean> {
  const port = providerPort(deps, provider);
  if (port === null) return false;
  let accessToken: string | null = null;
  let refreshToken: string | null = null;
  try {
    accessToken = openSecret(secretKey, tenantId, CONNECTOR_TOKEN_PURPOSE, secrets.access_token_sealed);
    refreshToken =
      secrets.refresh_token_sealed === null
        ? null
        : openSecret(secretKey, tenantId, CONNECTOR_TOKEN_PURPOSE, secrets.refresh_token_sealed);
  } catch {
    return false;
  }
  try {
    await withTimeout(
      port.revokeToken({ accessToken, refreshToken }),
      REVOKE_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

export function registerConnectorRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.connectors;

  app.get('/connectors', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) unavailable('Connectors');
    const connectors = store;
    const accounts = await runRead(deps, ctx, 'object:read', 'connector_account', (tx) =>
      connectors.listAccounts(tx),
    );
    const byProvider = new Map(accounts.map((account) => [account.provider, account]));
    const ports = deps.connectorProviders?.list() ?? [];
    const data = CONNECTOR_PROVIDERS.map((provider) => {
      const port = ports.find((entry) => entry.id === provider) ?? null;
      const account: ConnectorAccount | null = byProvider.get(provider) ?? null;
      return {
        provider,
        name: port?.name ?? PROVIDER_NAMES[provider],
        configured: port?.configured ?? false,
        account,
      };
    });
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.post('/connectors/:provider/authorize', async (request, reply) => {
    const ctx = tenantContext(request);
    const provider = providerParam(request.params);
    requireConnectorSignIn(ctx);
    if (store === undefined) unavailable('Connectors');
    const connectors = store;
    const port = providerPort(deps, provider);
    const state = newConnectorState();
    const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + STATE_TTL_MS);
    let authorizeUrl = '';
    await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'connector_account');
      secretKeyOrThrow(deps);
      if (port === null || !port.configured) {
        throw new DomainError('NOT_CONFIGURED', 'This provider is not set up on this server.');
      }
      await connectors.saveState(tx, {
        state_sha256: connectorStateSha256(state),
        provider,
        expires_at: expiresAt.toISOString(),
      });
      authorizeUrl = port.authorizeUrl({
        state,
        redirectUrl: connectorRedirectUrl(deps),
      });
    });
    const data = { authorize_url: authorizeUrl };
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.post('/connectors/callback', async (request, reply) => {
    const ctx = tenantContext(request);
    requireConnectorSignIn(ctx);
    const input = parseConnectorCallback(request.body);
    if (store === undefined) unavailable('Connectors');
    const connectors = store;
    const account = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'connector_account');
      // Checked before consumeState so a missing secret store cannot burn
      // the single-use state.
      const secretKey = secretKeyOrThrow(deps);
      const consumed = await connectors.consumeState(tx, connectorStateSha256(input.state));
      if (consumed === null) {
        throw new DomainError('VALIDATION_ERROR', INVALID_LINK_MESSAGE);
      }
      const port = providerPort(deps, consumed.provider);
      if (port === null || !port.configured) {
        throw new DomainError('NOT_CONFIGURED', 'This provider is not set up on this server.');
      }
      let tokens: ConnectorTokenSet;
      try {
        tokens = await port.exchangeCode({
          code: input.code,
          redirectUrl: connectorRedirectUrl(deps),
        });
      } catch {
        throw new DomainError('NOT_CONFIGURED', PROVIDER_REJECTED_MESSAGE);
      }
      const now = deps.now?.() ?? new Date();
      const secrets: ConnectorSecrets = {
        access_token_sealed: sealSecret(
          secretKey,
          ctx.tenantId,
          CONNECTOR_TOKEN_PURPOSE,
          tokens.access_token,
        ),
        refresh_token_sealed:
          tokens.refresh_token === null
            ? null
            : sealSecret(secretKey, ctx.tenantId, CONNECTOR_TOKEN_PURPOSE, tokens.refresh_token),
        token_expires_at:
          tokens.expires_in === null
            ? null
            : new Date(now.getTime() + tokens.expires_in * 1000).toISOString(),
        api_base: tokens.api_base,
      };
      return connectors.upsertAccount(tx, consumed.provider, {
        display_name: tokens.display_name,
        scopes: [...tokens.scopes],
        secrets,
      });
    });
    return reply.send(successEnvelope(account, ctx.requestId));
  });

  app.delete('/connectors/:provider', async (request, reply) => {
    const ctx = tenantContext(request);
    const provider = providerParam(request.params);
    requireConnectorSignIn(ctx);
    if (store === undefined) unavailable('Connectors');
    const connectors = store;
    const oldSecrets = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'connector_account');
      return connectors.disconnect(tx, provider);
    });
    // Revocation is best effort and happens after the local clear; a missing
    // secret key only means the provider cannot be reached for revocation.
    const revoked =
      oldSecrets !== null && deps.secretKey !== undefined && deps.secretKey !== null
        ? await revokeAtProvider(deps, provider, oldSecrets, deps.secretKey, ctx.tenantId)
        : false;
    const data = {
      provider,
      disconnected: oldSecrets !== null,
      revoked_at_provider: revoked,
    };
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.post('/connectors/:provider/sync', async (request, reply) => {
    const ctx = tenantContext(request);
    const provider = providerParam(request.params);
    if (store === undefined) unavailable('Connectors');
    const connectors = store;
    const result = await runWrite(
      deps,
      ctx,
      request,
      'syncConnector',
      'import:create',
      'connector_sync',
      async (tx, writeCtx) => {
        const run: ConnectorSyncRun = await connectors.createRun(tx, provider);
        return {
          status: 202,
          body: successEnvelope(run, writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/connectors/:provider/runs', async (request, reply) => {
    const ctx = tenantContext(request);
    const provider = providerParam(request.params);
    if (store === undefined) unavailable('Connectors');
    const connectors = store;
    const query = isPlainObject(request.query) ? request.query : {};
    const limit = parseRunsLimit(query.limit);
    const runs = await runRead(deps, ctx, 'import:create', 'connector_sync', (tx) =>
      connectors.listRuns(tx, provider, limit),
    );
    return reply.send(successEnvelope(runs, ctx.requestId));
  });
}
