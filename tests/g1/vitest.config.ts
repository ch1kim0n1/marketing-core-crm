import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// G1 gate run: every fixture test under tests/integration/imports plus the
// import worker's own Postgres integration suite (F08 crash resume at worker
// level). Used only by `pnpm test:g1`; tests/integration keeps its own config.
export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    include: [
      'tests/integration/imports/**/*.test.ts',
      'workers/import-worker/test/integration/**/*.test.ts',
    ],
    testTimeout: 30000,
    hookTimeout: 120000,
  },
});
