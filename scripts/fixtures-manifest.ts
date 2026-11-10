// Fixture manifest generator and verifier.
//
// tests/fixtures/manifest.json pins every fixture file by sha256 and byte size.
// Run `pnpm fixtures:manifest` after intentionally changing a fixture, then
// `pnpm fixtures:verify` (also run in CI) fails when a file changed without a
// matching manifest update.
//
// Usage:
//   node scripts/fixtures-manifest.ts --write   regenerate manifest.json
//   node scripts/fixtures-manifest.ts --check   verify manifest.json (default)

import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures');
const MANIFEST_PATH = path.join(FIXTURES_DIR, 'manifest.json');
const MANIFEST_REL = 'tests/fixtures/manifest.json';

export interface FixtureEntry {
  sha256: string;
  bytes: number;
}

export interface FixtureManifest {
  version: 1;
  files: Record<string, FixtureEntry>;
}

async function collectFixtureFiles(dir: string, prefix: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      await collectFixtureFiles(abs, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

async function hashFile(absPath: string): Promise<FixtureEntry> {
  const [content, info] = await Promise.all([readFile(absPath), stat(absPath)]);
  return { sha256: createHash('sha256').update(content).digest('hex'), bytes: info.size };
}

export async function scanFixtures(): Promise<Record<string, FixtureEntry>> {
  const relPaths: string[] = [];
  await collectFixtureFiles(FIXTURES_DIR, '', relPaths);
  const files: Record<string, FixtureEntry> = {};
  for (const rel of relPaths) {
    const repoRel = `tests/fixtures/${rel}`;
    if (repoRel === MANIFEST_REL) continue;
    files[repoRel] = await hashFile(path.join(FIXTURES_DIR, rel));
  }
  return files;
}

export async function buildManifest(): Promise<FixtureManifest> {
  return { version: 1, files: await scanFixtures() };
}

function serialize(manifest: FixtureManifest): string {
  const sorted: Record<string, FixtureEntry> = {};
  for (const key of Object.keys(manifest.files).sort()) {
    sorted[key] = manifest.files[key] as FixtureEntry;
  }
  return `${JSON.stringify({ version: manifest.version, files: sorted }, null, 2)}\n`;
}

export interface VerifyResult {
  ok: boolean;
  problems: string[];
  fileCount: number;
}

export async function verifyManifest(): Promise<VerifyResult> {
  const problems: string[] = [];
  let recorded: FixtureManifest;
  try {
    recorded = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as FixtureManifest;
  } catch (error) {
    return {
      ok: false,
      problems: [`cannot read ${MANIFEST_REL}: ${error instanceof Error ? error.message : String(error)}`],
      fileCount: 0,
    };
  }
  if (recorded.version !== 1 || typeof recorded.files !== 'object' || recorded.files === null) {
    return { ok: false, problems: [`${MANIFEST_REL} has an unsupported shape`], fileCount: 0 };
  }
  const actual = await scanFixtures();
  const recordedPaths = new Set(Object.keys(recorded.files));
  const actualPaths = new Set(Object.keys(actual));
  for (const repoRel of actualPaths) {
    if (!recordedPaths.has(repoRel)) {
      problems.push(`new fixture file not in manifest: ${repoRel}`);
      continue;
    }
    const want = recorded.files[repoRel] as FixtureEntry;
    const got = actual[repoRel] as FixtureEntry;
    if (want.sha256 !== got.sha256) {
      problems.push(`sha256 changed: ${repoRel}`);
    }
    if (want.bytes !== got.bytes) {
      problems.push(`byte size changed: ${repoRel} (manifest ${want.bytes}, actual ${got.bytes})`);
    }
  }
  for (const repoRel of recordedPaths) {
    if (!actualPaths.has(repoRel)) {
      problems.push(`manifest entry missing on disk: ${repoRel}`);
    }
  }
  return { ok: problems.length === 0, problems, fileCount: actualPaths.size };
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? '--check';
  if (mode === '--write') {
    const manifest = await buildManifest();
    await writeFile(MANIFEST_PATH, serialize(manifest));
    console.log(`fixtures:manifest wrote ${MANIFEST_REL} files=${Object.keys(manifest.files).length}`);
    return;
  }
  if (mode !== '--check') {
    console.error(`fixtures-manifest: unknown mode ${mode}; use --check or --write`);
    process.exitCode = 2;
    return;
  }
  const result = await verifyManifest();
  if (result.ok) {
    console.log(`fixtures:verify ok files=${result.fileCount}`);
    return;
  }
  for (const problem of result.problems) {
    console.error(`fixtures:verify FAIL ${problem}`);
  }
  console.error(
    'fixtures changed without a manifest update; run `pnpm fixtures:manifest` and review the diff',
  );
  process.exitCode = 1;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`fixtures-manifest failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
