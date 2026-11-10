// Fixture loader for tests. Reads tests/fixtures/imports/f<NN>_* files and
// returns raw bytes plus the parsed f<NN>_expected.json manifest when present.
//
// ids are case-insensitive: 'f01', 'F01' and '01' all resolve to F01.
// Fixtures that reuse another fixture's inputs (F09 reuses F01, F10 reuses
// F02) have no data files of their own; load the base fixture for bytes.
// F07 ships only f07_manifest.json describing generated archives.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { REPO_ROOT } from '../../../packages/db/src/env.ts';

const IMPORTS_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'imports');

export interface FixtureFile {
  /** Basename inside tests/fixtures/imports, e.g. f01_contacts.csv. */
  name: string;
  /** Raw file bytes. */
  bytes: Uint8Array;
  /** sha256 hex digest of bytes, for lineage and integrity assertions. */
  sha256: string;
}

export interface LoadedFixture {
  /** Normalized lowercase id, e.g. 'f01'. */
  id: string;
  /** Fixture catalog label, e.g. 'F01'. */
  fixture: string;
  /** Non-expected fixture files, sorted by name. Empty when the fixture reuses another. */
  files: FixtureFile[];
  /** Parsed f<NN>_expected.json, or null when the fixture has none (F07). */
  expected: unknown | null;
}

let dirListing: Promise<string[]> | undefined;

function listImportsDir(): Promise<string[]> {
  dirListing ??= readdir(IMPORTS_DIR);
  return dirListing;
}

function normalizeId(id: string): string {
  const match = /^f?(\d{1,2})$/i.exec(id.trim());
  if (match === null) {
    throw new Error(`loadFixture: expected an id like 'f01' or 'F01', got '${id}'`);
  }
  return `f${(match[1] as string).padStart(2, '0')}`;
}

export async function loadFixture(id: string): Promise<LoadedFixture> {
  const norm = normalizeId(id);
  const fixture = `F${norm.slice(1)}`;
  const prefix = `${norm}_`;
  const names = (await listImportsDir())
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b));

  const expectedName = `${norm}_expected.json`;
  const dataNames = names.filter((name) => name !== expectedName);
  if (dataNames.length === 0 && !names.includes(expectedName)) {
    throw new Error(`loadFixture: no files found for ${fixture} in tests/fixtures/imports`);
  }

  const files: FixtureFile[] = [];
  for (const name of dataNames) {
    const bytes = new Uint8Array(await readFile(path.join(IMPORTS_DIR, name)));
    files.push({ name, bytes, sha256: createHash('sha256').update(bytes).digest('hex') });
  }

  let expected: unknown | null = null;
  if (names.includes(expectedName)) {
    const raw = await readFile(path.join(IMPORTS_DIR, expectedName), 'utf8');
    try {
      expected = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new Error(
        `loadFixture: ${expectedName} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { id: norm, fixture, files, expected };
}
