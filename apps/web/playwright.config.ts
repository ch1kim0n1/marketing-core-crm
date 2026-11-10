import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  use: {
    baseURL: 'http://localhost:4201',
    trace: 'retain-on-failure',
    // Fades would make axe sample half-transparent colors; reduced motion is also a real user setting.
    reducedMotion: 'reduce',
    // M9: the first-run tour would cover every page in every spec. tour.spec.ts clears this.
    storageState: {
      cookies: [],
      origins: [
        { origin: 'http://localhost:4201', localStorage: [{ name: 'bc.tour.suppress', value: '1' }] },
      ],
    },
  },
  webServer: {
    command: 'pnpm dev',
    // Explicit so a clean checkout needs no untracked .env file.
    env: { NEXT_PUBLIC_API_MOCKS: '1', NEXT_PUBLIC_WORKSPACE_ID: 'mock-workspace' },
    url: 'http://localhost:4201',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
