import { defineConfig } from '@playwright/test';

import { prepareNextEnv } from './e2e/next-env.ts';

prepareNextEnv('.next');

// Parallel lanes set PW_PORT so each runs its own dev server.
const port = Number(process.env.PW_PORT ?? 4201);

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/warm-up.ts',
  timeout: 60_000,
  // One retry for first-compile timeouts of `next dev` on a loaded machine. A retried pass is
  // reported as flaky in the summary, so it stays visible.
  retries: 1,
  workers: 1,
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
    // Fades would make axe sample half-transparent colors; reduced motion is also a real user setting.
    reducedMotion: 'reduce',
    // M9: the first-run tour would cover every page in every spec. tour.spec.ts clears this.
    storageState: {
      cookies: [],
      origins: [
        { origin: `http://localhost:${port}`, localStorage: [{ name: 'bc.tour.suppress', value: '1' }] },
      ],
    },
  },
  webServer: {
    command: `pnpm exec next dev -p ${port}`,
    // Explicit so a clean checkout needs no untracked .env file.
    env: { NEXT_PUBLIC_API_MOCKS: '1', NEXT_PUBLIC_WORKSPACE_ID: 'mock-workspace' },
    url: `http://localhost:${port}`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
