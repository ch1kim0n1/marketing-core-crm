import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `next dev` rewrites next-env.d.ts to point at its own build folder. The mock run uses .next and
// the full-stack run uses .next-real, so when one starts after the other the file changes under a
// running dev server, which then reloads pages in a loop. Writing the exact content first makes
// Next skip the write (it compares before writing).
export function prepareNextEnv(distDir: string): void {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'next-env.d.ts');
  const content = [
    '/// <reference types="next" />',
    '/// <reference types="next/image-types/global" />',
    `import "./${distDir}/dev/types/routes.d.ts";`,
    `import "./${distDir}/dev/types/root-params.d.ts";`,
    '',
    '// NOTE: This file should not be edited',
    '// see https://nextjs.org/docs/app/api-reference/config/typescript for more information.',
    '',
  ].join('\n');
  if (fs.readFileSync(file, 'utf8') !== content) fs.writeFileSync(file, content);
}
