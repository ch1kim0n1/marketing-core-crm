import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { MigrationFile } from './plan.ts';

export async function listMigrationFiles(dir: string): Promise<MigrationFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  return Promise.all(
    names.map(async (filename) => {
      const filePath = path.join(dir, filename);
      const sha256 = createHash('sha256').update(await readFile(filePath)).digest('hex');
      return { filename, path: filePath, sha256 };
    }),
  );
}
