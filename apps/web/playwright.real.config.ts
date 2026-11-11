import { defineConfig } from '@playwright/test';

import { prepareNextEnv } from './e2e/next-env.ts';

prepareNextEnv('.next-real');

// Full-stack run: a real browser, the real Next.js app, the real API, the import worker, local
// Postgres and MinIO, and the mock OIDC issuer from `pnpm dev:infra`. No MSW. Run it with
//   pnpm --filter @bc/web test:e2e:real
// after `pnpm dev:infra`, `pnpm db:migrate`, `node packages/db/src/dev-roles.ts`.
const WEB_PORT = Number(process.env.PW_REAL_WEB_PORT ?? 4301);
const API_PORT = Number(process.env.PW_REAL_API_PORT ?? 3301);
const WORKER_PORT = Number(process.env.PW_REAL_WORKER_PORT ?? 3302);
const ISSUER = process.env.OIDC_ISSUER ?? 'http://localhost:58080/default';

const apiEnv = {
  PORT: String(API_PORT),
  DATABASE_URL: 'postgres://bc_runtime:bc-dev-runtime@localhost:54329/business_core',
  AUTH_RESOLVER_DATABASE_URL: 'postgres://bc_resolver:bc-dev-resolver@localhost:54329/business_core',
  MIGRATION_DATABASE_URL: 'postgres://postgres:postgres@localhost:54329/business_core',
  S3_ENDPOINT: 'http://localhost:59000',
  S3_BUCKET: 'bc-dev-artifacts',
  S3_ACCESS_KEY_ID: 'minioadmin',
  S3_SECRET_ACCESS_KEY: 'minioadmin',
  OIDC_ISSUER: ISSUER,
  OIDC_AUDIENCE: 'bc-dev,default',
  OIDC_JWKS_URI: `${ISSUER}/jwks`,
  MODEL_PROVIDER: 'none',
  IMPORT_MAX_BYTES: '52428800',
  IMPORT_MAX_ROWS: '100000',
  IMPORT_BATCH_SIZE: '500',
};

export default defineConfig({
  testDir: './e2e-real',
  globalSetup: './e2e-real/warm-up.ts',
  timeout: 120_000,
  // One retry for first-compile timeouts of `next dev` on a loaded machine; a retried pass shows as flaky.
  retries: 1,
  workers: 1,
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    reducedMotion: 'reduce',
  },
  webServer: [
    {
      command: 'node ../api/src/main.ts',
      env: apiEnv,
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node ../../workers/import-worker/src/main.ts',
      // The worker answers a health check on PORT when it is set.
      env: { ...apiEnv, PORT: String(WORKER_PORT) },
      url: `http://localhost:${WORKER_PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `pnpm exec next dev -p ${WEB_PORT}`,
      env: {
        NEXT_DIST_DIR: '.next-real',
        NEXT_PUBLIC_AUTH_MODE: 'oidc',
        NEXT_PUBLIC_OIDC_ISSUER: ISSUER,
        NEXT_PUBLIC_OIDC_CLIENT_ID: 'bc-dev',
        API_INTERNAL_URL: `http://localhost:${API_PORT}`,
      },
      url: `http://localhost:${WEB_PORT}/healthz`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
