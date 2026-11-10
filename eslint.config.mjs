import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/.next/**',
      '**/.next-real/**',
      '**/next-env.d.ts',
      '**/test-results/**',
      '**/playwright-report/**',
      'pnpm-lock.yaml',
      '**/src/generated/**',
      'packages/twenty-ui/**',
      '.devin-crew/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
