import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';

import { createSchemaValidator } from '@bc/db';

import { buildApp } from '../src/app.ts';
import type { AssistantConfig, AssistantModel } from '../src/assistant/model.ts';
import type { ApiKeyDirectory } from '@bc/contracts';
import { createOidcVerifier, type TokenVerifier } from '../src/auth.ts';
import { createStaticTenantResolver, WORKSPACE_HEADER } from '../src/tenancy.ts';
import { createMemoryStore, type MemoryStore } from './fakes/memory-store.ts';
import { createFakeMappingValidator } from './fakes/mapping.ts';
import { createFakeConnectorProviders, type FakeConnectorProviders } from './fakes/connectors.ts';
import type { ConnectorProvidersPort } from '../src/connectors/ports.ts';
import type { Capability } from '@bc/contracts';

export const TEST_ISSUER = 'https://idp.test';
export const TEST_AUDIENCE = 'bc-test';

export const TENANT_A = '11111111-1111-4111-8111-111111111111';
export const TENANT_B = '22222222-2222-4222-8222-222222222222';
export const PRINCIPAL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const PRINCIPAL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const PRINCIPAL_CAROL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const PRINCIPAL_DAVE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const PRINCIPAL_ERIN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const PRINCIPAL_FRANK = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

export const ALL_CAPABILITIES: Capability[] = [
  'schema:write',
  'object:read',
  'object:create',
  'object:update',
  'object:archive',
  'relation:create',
  'import:create',
  'import:approve',
  'import:execute',
  'audit:read',
  'agent:plan',
  'agent:execute',
  'workspace:admin',
  'workspace:owner',
];

export const VIEWER_CAPABILITIES: Capability[] = ['object:read', 'audit:read'];
export const READ_ONLY_CAPABILITIES: Capability[] = ['object:read'];
// M11b: the standard member role can propose plans but not decide them.
export const MEMBER_CAPABILITIES: Capability[] = [
  'object:read',
  'object:create',
  'object:update',
  'object:archive',
  'relation:create',
  'import:create',
  'import:approve',
  'import:execute',
  'agent:plan',
];

export interface SignOptions {
  readonly sub?: string;
  readonly issuer?: string;
  readonly audience?: string | string[];
  readonly expiresIn?: string | number;
  readonly includeExpiry?: boolean;
  readonly typ?: string;
  /** Optional email claim, used by invitation accept tests (contract v13). */
  readonly email?: string;
}

export type TestPrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

export interface TestAuth {
  readonly verifier: TokenVerifier;
  readonly signToken: (options?: SignOptions) => Promise<string>;
  readonly signTokenWithKey: (privateKey: TestPrivateKey, options?: SignOptions) => Promise<string>;
}

export async function createTestAuth(): Promise<TestAuth> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'test-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const verifier = createOidcVerifier({ jwks, issuer: TEST_ISSUER, audience: TEST_AUDIENCE });

  const build = async (key: TestPrivateKey, options: SignOptions = {}): Promise<string> => {
    let jwt = new SignJWT(options.email !== undefined ? { email: options.email } : {})
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...(options.typ ? { typ: options.typ } : {}) })
      .setIssuer(options.issuer ?? TEST_ISSUER)
      .setAudience(options.audience ?? TEST_AUDIENCE)
      .setSubject(options.sub ?? 'alice')
      .setIssuedAt();
    if (options.includeExpiry !== false) {
      jwt = jwt.setExpirationTime(options.expiresIn ?? '5m');
    }
    return jwt.sign(key);
  };

  return {
    verifier,
    signToken: (options) => build(privateKey, options),
    signTokenWithKey: (key, options) => build(key, options),
  };
}

export interface TestApp {
  readonly app: FastifyInstance;
  readonly store: MemoryStore;
  readonly auth: TestAuth;
  readonly resolver: ReturnType<typeof createStaticTenantResolver>;
  /** M11c: the injected provider fakes (exchangeCalls, revokeCalls, toggles). */
  readonly connectorProviders: FakeConnectorProviders;
  readonly tokens: {
    readonly alice: string;
    readonly bob: string;
    readonly carol: string;
    readonly dave: string;
    readonly erin: string;
    readonly frank: string;
  };
}

export interface TestAppOptions {
  /** Assistant model and daily cap; omit for model_unavailable behavior. */
  readonly assistant?: AssistantConfig;
  /** Injectable clock for export expiry tests. */
  readonly now?: () => Date;
  /** BC_SECRET_KEY already parsed to 32 bytes; enables webhook and model-key sealing. */
  readonly secretKey?: Buffer | null;
  /** WEBHOOK_ALLOW_INSECURE=1 equivalent for webhook URL checks. */
  readonly webhookAllowInsecure?: boolean;
  /** BYOK model factory; tests inject a fake to capture the opened key. */
  readonly modelForKey?: (apiKey: string, model: string) => AssistantModel;
  /** Override the cross-tenant API key directory (defaults to the memory store's). */
  readonly apiKeyDirectory?: ApiKeyDirectory;
  /** Enables request logging into this stream so tests can assert no secrets leak. */
  readonly logStream?: NodeJS.WritableStream;
  /** M11a retention day counts; defaults to the contract 30/365/30. */
  readonly retentionPolicy?: { upload_days: number; audit_days: number; purge_days: number };
  /** M11a public web URL for invitation accept_url; default http://localhost:3000. */
  readonly webPublicUrl?: string;
  /** M11b plan lifetime in hours; defaults to the contract 24. */
  readonly agentPlanTtlHours?: number;
  /** M11c provider definitions; defaults to the fake pair (both configured). */
  readonly connectorProviders?: ConnectorProvidersPort;
  /** M11c OAuth redirect URI; defaults to `${webPublicUrl}/connect/callback`. */
  readonly connectorConfig?: { redirectUrl: string };
  /** M11d setup thresholds; defaults to the contract values. */
  readonly setupConfig?: {
    minConfidence: number;
    maxInvalidPercent: number;
    maxInvalidRows: number;
    tickMs: number;
    autoEnabled: boolean;
  };
}

export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const store = createMemoryStore();
  const auth = await createTestAuth();
  const resolver = createStaticTenantResolver();
  resolver.add({
    issuer: TEST_ISSUER,
    subject: 'alice',
    workspaceId: TENANT_A,
    tenantId: TENANT_A,
    principalId: PRINCIPAL_A,
    capabilities: ALL_CAPABILITIES,
  });
  resolver.add({
    issuer: TEST_ISSUER,
    subject: 'bob',
    workspaceId: TENANT_B,
    tenantId: TENANT_B,
    principalId: PRINCIPAL_B,
    capabilities: ALL_CAPABILITIES,
  });
  resolver.add({
    issuer: TEST_ISSUER,
    subject: 'carol',
    workspaceId: TENANT_A,
    tenantId: TENANT_A,
    principalId: PRINCIPAL_CAROL,
    capabilities: VIEWER_CAPABILITIES,
  });
  resolver.add({
    issuer: TEST_ISSUER,
    subject: 'dave',
    workspaceId: TENANT_A,
    tenantId: TENANT_A,
    principalId: PRINCIPAL_DAVE,
    capabilities: READ_ONLY_CAPABILITIES,
  });
  resolver.add({
    issuer: TEST_ISSUER,
    subject: 'erin',
    workspaceId: TENANT_A,
    tenantId: TENANT_A,
    principalId: PRINCIPAL_ERIN,
    capabilities: ['audit:read'],
  });
  resolver.add({
    issuer: TEST_ISSUER,
    subject: 'frank',
    workspaceId: TENANT_A,
    tenantId: TENANT_A,
    principalId: PRINCIPAL_FRANK,
    capabilities: MEMBER_CAPABILITIES,
  });

  const connectorProviders =
    (options.connectorProviders as FakeConnectorProviders | undefined) ??
    createFakeConnectorProviders();

  const app = buildApp({
    verifier: auth.verifier,
    tenants: resolver,
    uow: store.uow,
    objectTypes: store.objectTypes,
    objects: store.objects,
    relations: store.relations,
    idempotency: store.idempotency,
    authorizer: store.authorizer,
    audit: store.audit,
    imports: store.imports,
    importQueue: store.importQueue,
    artifacts: store.artifacts,
    importMaxBytes: 1024,
    mapping: createFakeMappingValidator(),
    access: store.access,
    preferences: store.preferences,
    history: store.history,
    customFields: store.customFields,
    apiKeys: store.apiKeys,
    apiKeyDirectory: options.apiKeyDirectory ?? store.apiKeyDirectory,
    webhooks: store.webhooks,
    workspaceSettings: store.workspaceSettings,
    relationTypes: store.relationTypes,
    members: store.members,
    invitations: store.invitations,
    invitationDirectory: store.invitationDirectory,
    invitationAcceptor: store.invitationAcceptor,
    lifecycle: store.lifecycle,
    retention: store.retention,
    aiSettings: store.aiSettings,
    customFieldEditor: store.customFieldEditor,
    agentPlans: store.agentPlans,
    agentAuthority: store.agentAuthority,
    agentActions: store.agentActions,
    management: store.management,
    connectors: store.connectors,
    diagnostics: store.diagnostics,
    setup: store.setup,
    setupQueue: store.setupQueue,
    playbooks: store.playbooks,
    ...(options.setupConfig !== undefined ? { setupConfig: options.setupConfig } : {}),
    connectorProviders,
    connectorConfig:
      options.connectorConfig ??
      {
        redirectUrl: `${options.webPublicUrl ?? 'http://localhost:3000'}/connect/callback`,
      },
    schemaValidator: createSchemaValidator(),
    ...(options.agentPlanTtlHours !== undefined ? { agentPlanTtlHours: options.agentPlanTtlHours } : {}),
    ...(options.retentionPolicy !== undefined ? { retentionPolicy: options.retentionPolicy } : {}),
    ...(options.webPublicUrl !== undefined ? { webPublicUrl: options.webPublicUrl } : {}),
    secretKey: options.secretKey ?? null,
    webhookAllowInsecure: options.webhookAllowInsecure === true,
    ...(options.modelForKey !== undefined ? { modelForKey: options.modelForKey } : {}),
    ...(options.assistant !== undefined ? { assistant: options.assistant } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  }, options.logStream !== undefined ? { logger: true, logStream: options.logStream } : {});

  const [alice, bob, carol, dave, erin, frank] = await Promise.all([
    auth.signToken({ sub: 'alice' }),
    auth.signToken({ sub: 'bob' }),
    auth.signToken({ sub: 'carol' }),
    auth.signToken({ sub: 'dave' }),
    auth.signToken({ sub: 'erin' }),
    auth.signToken({ sub: 'frank' }),
  ]);

  return { app, store, auth, resolver, connectorProviders, tokens: { alice, bob, carol, dave, erin, frank } };
}

export interface CallOptions {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly token?: string | null;
  readonly workspace?: string | null;
  readonly body?: unknown;
  readonly idempotencyKey?: string | null;
  readonly headers?: Record<string, string>;
}

export async function call(app: FastifyInstance, options: CallOptions) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token !== null && options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.workspace !== null && options.workspace !== undefined) {
    headers[WORKSPACE_HEADER] = options.workspace;
  }
  if (options.idempotencyKey !== null && options.idempotencyKey !== undefined) {
    headers['idempotency-key'] = options.idempotencyKey;
  }
  return app.inject({
    method: options.method,
    url: options.path,
    headers,
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
}
