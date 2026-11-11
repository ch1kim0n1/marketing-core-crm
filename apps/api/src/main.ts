import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { createRemoteJWKSet } from 'jose';

import type {
  AccessReader,
  ApiKeyDirectory,
  ArtifactStore,
  PreferencesRepository,
  RecoveryRepository,
  WorkspaceProvisioner,
} from '@bc/contracts';
import {
  createDb,
  createInvitationAcceptor,
  createInvitationDirectory,
  createS3ArtifactStore,
  createSchemaValidator,
  type DbHandle,
  type S3ArtifactStoreConfig,
} from '@bc/db';
import { validateMappingIr } from '@bc/migration-core';
import { parseSecretKey } from '@bc/domain/secrets';

import { createConnectorProvidersPort } from './connectors/runtime.ts';
import { createOpenAiAssistantModel } from './assistant/provider-openai.ts';
import type { AssistantConfig } from './assistant/model.ts';
import { buildApp } from './app.ts';
import { createOidcVerifier, type TokenVerifier } from './auth.ts';
import { runSetupTick } from './setup/orchestrator.ts';
import type { ApiDeps, SetupConfig } from './routes.ts';
import {
  createDirectoryTenantResolver,
  createStaticTenantResolver,
  type DirectoryTenantResolver,
  type StaticMembershipEntry,
  type TenantResolver,
} from './tenancy.ts';

export interface ProductionAppOptions {
  /** Environment lookup. Defaults to process.env when omitted. */
  readonly env?: Record<string, string | undefined>;
  /**
   * Artifact store override for tests and local runs. When omitted the S3
   * store is built from S3_* env vars.
   */
  readonly artifactStore?: ArtifactStore;
  /**
   * Static tenant memberships for tests. When omitted the directory resolver
   * is used and AUTH_RESOLVER_DATABASE_URL is required.
   */
  readonly memberships?: readonly StaticMembershipEntry[];
  /** Token verifier override for tests. When omitted OIDC_* env vars are required. */
  readonly verifier?: TokenVerifier;
  readonly logger?: boolean;
}

export interface ProductionApp {
  readonly app: FastifyInstance;
  readonly db: DbHandle;
}

function envRequired(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function envWithDefault(
  env: Record<string, string | undefined>,
  name: string,
  fallback: string,
): string {
  const value = env[name];
  return value === undefined || value === '' ? fallback : value;
}

function envInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

function envNumber(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative number`);
  }
  return value;
}

// M11d setup thresholds (contract v16 section 3): SETUP_AUTO_ENABLED=0 stops
// the queue loop, SETUP_TICK_MS is the poll interval, and the three limits
// decide which imports the orchestrator may approve by itself.
function setupConfig(env: Record<string, string | undefined>): SetupConfig {
  return {
    minConfidence: envNumber(env, 'SETUP_MIN_CONFIDENCE', 0.8),
    maxInvalidPercent: envNumber(env, 'SETUP_MAX_INVALID_PERCENT', 5),
    maxInvalidRows: envInt(env, 'SETUP_MAX_INVALID_ROWS', 200),
    tickMs: envInt(env, 'SETUP_TICK_MS', 3000),
    autoEnabled: envWithDefault(env, 'SETUP_AUTO_ENABLED', '1') !== '0',
  };
}

function s3Config(env: Record<string, string | undefined>): S3ArtifactStoreConfig {
  return {
    endpoint: envRequired(env, 'S3_ENDPOINT'),
    bucket: envRequired(env, 'S3_BUCKET'),
    region: envWithDefault(env, 'S3_REGION', 'us-east-1'),
    accessKeyId: envRequired(env, 'S3_ACCESS_KEY_ID'),
    secretAccessKey: envRequired(env, 'S3_SECRET_ACCESS_KEY'),
    forcePathStyle: envWithDefault(env, 'S3_FORCE_PATH_STYLE', 'true') === 'true',
  };
}

// M11a retention policy (contract v13 section 5): uploads live
// RETENTION_UPLOAD_DAYS days, audit events RETENTION_AUDIT_DAYS days and a
// deleted workspace is purged RETENTION_PURGE_DAYS days after deletion.
function retentionPolicy(env: Record<string, string | undefined>) {
  return {
    upload_days: envInt(env, 'RETENTION_UPLOAD_DAYS', 30),
    audit_days: envInt(env, 'RETENTION_AUDIT_DAYS', 365),
    purge_days: envInt(env, 'RETENTION_PURGE_DAYS', 30),
  };
}

function webPublicUrl(env: Record<string, string | undefined>): string {
  return envWithDefault(env, 'WEB_PUBLIC_URL', 'http://localhost:3000');
}

// M11c OAuth redirect (contract v15): CONNECTOR_REDIRECT_URL wins; otherwise
// the web app's /connect/callback under WEB_PUBLIC_URL. The owner registers
// exactly this URL at each provider.
function connectorRedirectUrl(env: Record<string, string | undefined>): string {
  const configured = env.CONNECTOR_REDIRECT_URL;
  if (configured !== undefined && configured.trim() !== '') {
    return configured.trim();
  }
  const base = webPublicUrl(env);
  return `${base.endsWith('/') ? base.slice(0, -1) : base}/connect/callback`;
}

// Browser direct uploads need CORS on the bucket (contract v13 section 8).
// Origins come from S3_CORS_ORIGINS (comma separated) or fall back to the
// web app URL. This never blocks startup: a store without ensureCors or a
// failed call only logs a warning line.
function corsOrigins(env: Record<string, string | undefined>): string[] {
  const raw = env.S3_CORS_ORIGINS;
  if (raw !== undefined && raw.trim() !== '') {
    return raw
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0);
  }
  // No explicit origin configured: set no rule. The localhost default of WEB_PUBLIC_URL must never be
  // written to a real bucket.
  const web = env.WEB_PUBLIC_URL;
  return web !== undefined && web.trim() !== '' ? [web.trim()] : [];
}

// MODEL_PROVIDER=openai with MODEL_NAME and MODEL_API_KEY selects the OpenAI
// Responses provider; anything else (including the `none` dev default) leaves
// the assistant without a server model so asks abstain with model_unavailable.
// MODEL_NAME is still reported for BYOK requests and the model-key status.
function assistantConfig(env: Record<string, string | undefined>): AssistantConfig {
  const dailyCap = envInt(env, 'ASSISTANT_DAILY_CAP', 200);
  const modelName = env.MODEL_NAME;
  const base: AssistantConfig = {
    dailyCap,
    ...(modelName !== undefined && modelName !== '' ? { modelName } : {}),
  };
  if (envWithDefault(env, 'MODEL_PROVIDER', 'none') !== 'openai') {
    return base;
  }
  const apiKey = env.MODEL_API_KEY;
  if (apiKey === undefined || apiKey === '' || modelName === undefined || modelName === '') {
    return base;
  }
  return {
    ...base,
    model: createOpenAiAssistantModel({ apiKey, model: modelName }),
  };
}

export function buildProductionApp(options: ProductionAppOptions = {}): ProductionApp {
  const env = options.env ?? process.env;
  const db = createDb({ databaseUrl: envRequired(env, 'DATABASE_URL') });
  const artifacts = options.artifactStore ?? createS3ArtifactStore(s3Config(env));
  const importMaxBytes = envInt(env, 'IMPORT_MAX_BYTES', 50 * 1024 * 1024);

  const tenants: TenantResolver =
    options.memberships !== undefined
      ? createStaticTenantResolver(options.memberships)
      : createDirectoryTenantResolver({
          databaseUrl: envRequired(env, 'AUTH_RESOLVER_DATABASE_URL'),
        });

  // The directory resolver's bc_resolver pool also reads
  // auth_private.api_key_directory; the static test resolver has no pool, so
  // API key auth stays unavailable there.
  const apiKeyDirectory = 'find' in tenants ? (tenants as unknown as ApiKeyDirectory) : undefined;

  const verifier =
    options.verifier ??
    createOidcVerifier({
      jwks: createRemoteJWKSet(new URL(envRequired(env, 'OIDC_JWKS_URI'))),
      issuer: envRequired(env, 'OIDC_ISSUER'),
      // One value, or several separated by commas (any match is accepted). The mock issuer puts
      // its issuer id in aud for browser sign-in, so dev and staging list both. A real provider
      // gets exactly one.
      audience: envRequired(env, 'OIDC_AUDIENCE')
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    });

  // M11a invitation accept runs outside a tenant unit of work: the directory
  // reads auth_private.invitation_directory through the bc_resolver pool and
  // the acceptor opens its own transaction on the runtime pool. The static
  // test resolver has no pool, so the directory stays unavailable there.
  const resolverPool = 'pool' in tenants ? (tenants as DirectoryTenantResolver).pool : undefined;
  const invitationDirectory =
    resolverPool !== undefined ? createInvitationDirectory(resolverPool) : undefined;
  const invitationAcceptor = createInvitationAcceptor(db.runtimePool);

  const deps: ApiDeps = {
    verifier,
    tenants,
    uow: db.uow,
    objectTypes: db.objectTypes,
    objects: db.objects,
    relations: db.relations,
    idempotency: db.idempotency,
    authorizer: db.authorizer,
    audit: db.audit,
    imports: db.imports,
    importQueue: db.queue,
    artifacts,
    importMaxBytes,
    mapping: { validateMappingIr },
    // db.access lands with the db lane's AccessReader work; until then the
    // members route reports SERVICE_UNAVAILABLE instead of failing startup.
    access: (db as unknown as { access?: AccessReader }).access,
    preferences: (db as unknown as { preferences?: PreferencesRepository }).preferences,
    recovery: (db as unknown as { recovery?: RecoveryRepository }).recovery,
    workspaces: (db as unknown as { workspaces?: WorkspaceProvisioner }).workspaces,
    assistant: assistantConfig(env),
    history: db.history,
    customFields: db.customFields,
    apiKeys: db.apiKeys,
    apiKeyDirectory,
    webhooks: db.webhooks,
    workspaceSettings: db.workspaceSettings,
    relationTypes: db.relationTypes,
    members: db.members,
    invitations: db.invitations,
    invitationDirectory,
    invitationAcceptor,
    lifecycle: db.lifecycle,
    retention: db.retention,
    aiSettings: db.aiSettings,
    customFieldEditor: db.customFieldEditor,
    retentionPolicy: retentionPolicy(env),
    webPublicUrl: webPublicUrl(env),
    agentPlans: db.agentPlans,
    agentAuthority: db.agentAuthority,
    agentActions: db.agentActions,
    management: db.management,
    agentPlanTtlHours: envInt(env, 'AGENT_PLAN_TTL_HOURS', 24),
    schemaValidator: createSchemaValidator(),
    connectors: db.connectors,
    diagnostics: db.diagnostics,
    connectorConfig: { redirectUrl: connectorRedirectUrl(env) },
    connectorProviders: createConnectorProvidersPort(env),
    secretKey: parseSecretKey(env.BC_SECRET_KEY),
    webhookAllowInsecure: env.WEBHOOK_ALLOW_INSECURE === '1',
    modelForKey: (apiKey, model) => createOpenAiAssistantModel({ apiKey, model }),
    setup: db.setup,
    setupQueue: db.setupQueue,
    playbooks: db.playbooks,
    setupConfig: setupConfig(env),
  };

  const app = buildApp(deps, { logger: options.logger ?? false });

  // M11d setup loop: polls the cross-tenant queue while the app runs. Tests
  // call runSetupTick directly and never start this timer.
  const config = deps.setupConfig;
  const setupTimer =
    config !== undefined && config.autoEnabled
      ? setInterval(() => {
          void runSetupTick(deps).catch(() => {
            app.log.warn('setup tick failed');
          });
        }, config.tickMs)
      : null;
  setupTimer?.unref();

  app.addHook('onReady', async () => {
    const ensureCors = artifacts.ensureCors;
    if (ensureCors === undefined) return;
    const origins = corsOrigins(env);
    if (origins.length === 0) return;
    try {
      await ensureCors.call(artifacts, origins);
      app.log.info('bucket CORS ensured');
    } catch {
      app.log.warn('bucket CORS could not be set');
    }
  });

  app.addHook('onClose', async () => {
    if (setupTimer !== null) clearInterval(setupTimer);
    const closable = tenants as TenantResolver & { close?: () => Promise<void> };
    await closable.close?.();
    await db.close();
  });

  return { app, db };
}

const invokedAsScript =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (invokedAsScript) {
  const { app } = buildProductionApp({ env: process.env, logger: true });
  const port = Number(
    envWithDefault(process.env, 'PORT', envWithDefault(process.env, 'API_PORT', '3001')),
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  await app.listen({ port, host: '0.0.0.0' });
}
