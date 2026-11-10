import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { createRemoteJWKSet } from 'jose';

import type { ArtifactStore } from '@bc/contracts';
import {
  createDb,
  createS3ArtifactStore,
  type DbHandle,
  type S3ArtifactStoreConfig,
} from '@bc/db';
import { validateMappingIr } from '@bc/migration-core';

import { buildApp } from './app.ts';
import { createOidcVerifier, type TokenVerifier } from './auth.ts';
import {
  createDirectoryTenantResolver,
  createStaticTenantResolver,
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

function envInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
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

  const verifier =
    options.verifier ??
    createOidcVerifier({
      jwks: createRemoteJWKSet(new URL(envRequired(env, 'OIDC_JWKS_URI'))),
      issuer: envRequired(env, 'OIDC_ISSUER'),
      audience: envRequired(env, 'OIDC_AUDIENCE'),
    });

  const app = buildApp(
    {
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
    },
    { logger: options.logger ?? false },
  );

  app.addHook('onClose', async () => {
    const closable = tenants as TenantResolver & { close?: () => Promise<void> };
    await closable.close?.();
    await db.close();
  });

  return { app, db };
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (invokedAsScript) {
  const { app } = buildProductionApp({ env: process.env, logger: true });
  const port = Number(envWithDefault(process.env, 'PORT', envWithDefault(process.env, 'API_PORT', '3001')));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  await app.listen({ port, host: '0.0.0.0' });
}
