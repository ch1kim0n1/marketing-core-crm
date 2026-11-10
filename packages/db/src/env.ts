import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// Dev-container defaults from engineering/local-development-bootstrap.md and the
// local-infra crew contract. Real secrets never appear here; .env overrides these.
export const DEV_DEFAULTS: Readonly<Record<string, string>> = {
  // M2 roles from packages/db/sql/dev-roles.sql. DATABASE_URL uses the
  // least-privilege runtime role; MIGRATION_DATABASE_URL stays the superuser.
  DATABASE_URL: 'postgres://bc_runtime:bc-dev-runtime@localhost:54329/business_core',
  MIGRATION_DATABASE_URL: 'postgres://postgres:postgres@localhost:54329/business_core',
  AUTH_RESOLVER_DATABASE_URL:
    'postgres://bc_resolver:bc-dev-resolver@localhost:54329/business_core',
  BC_MIGRATOR_PASSWORD: 'bc-dev-migrator',
  BC_RUNTIME_PASSWORD: 'bc-dev-runtime',
  BC_RESOLVER_PASSWORD: 'bc-dev-resolver',
  S3_ENDPOINT: 'http://localhost:59000',
  S3_BUCKET: 'bc-dev-artifacts',
  S3_REGION: 'us-east-1',
  S3_ACCESS_KEY_ID: 'minioadmin',
  S3_SECRET_ACCESS_KEY: 'minioadmin',
  OIDC_ISSUER: 'http://localhost:58080/default',
  OIDC_AUDIENCE: 'bc-dev',
  OIDC_JWKS_URI: 'http://localhost:58080/default/jwks',
  API_PUBLIC_URL: 'http://localhost:3001',
  WEB_PUBLIC_URL: 'http://localhost:3000',
  IMPORT_MAX_BYTES: '52428800',
  IMPORT_MAX_ROWS: '100000',
  IMPORT_MAX_DECOMPRESSED_BYTES: '262144000',
  IMPORT_BATCH_SIZE: '500',
  IMPORT_WORKER_CONCURRENCY: '2',
  OTEL_EXPORTER_OTLP_ENDPOINT: '',
  MODEL_PROVIDER: 'none',
  MODEL_NAME: '',
  MODEL_API_KEY: '',
};

export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function loadDotEnv(filePath: string = path.join(REPO_ROOT, '.env')): void {
  if (!existsSync(filePath)) return;
  for (const [key, value] of Object.entries(parseDotEnv(readFileSync(filePath, 'utf8')))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export function envOr(name: string): string {
  const value = process.env[name] ?? DEV_DEFAULTS[name];
  if (value === undefined) {
    throw new Error(`Missing required environment variable ${name} and no dev default exists`);
  }
  return value;
}

export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(moduleUrl);
}
