#!/usr/bin/env node
// G1 gate report. Reads the recorded import runs (.tmp/g1/records.jsonl), the
// vitest JSON output (.tmp/g1/vitest.json), the fixture manifest and package
// versions, then writes tests/g1/G1-REPORT.md and tests/g1/g1-report.json.
//
// Nothing here invents results: a fixture is PASS only when recorded vitest
// assertions for it passed, FAIL when any failed or none were recorded. The
// process exits 1 whenever the verdict is FAIL.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP_G1 = path.join(ROOT, '.tmp', 'g1');
const RECORDS_PATH = path.join(TMP_G1, 'records.jsonl');
const VITEST_PATH = path.join(TMP_G1, 'vitest.json');
const STRESS_PATH = path.join(TMP_G1, 'stress.json');
const MANIFEST_PATH = path.join(ROOT, 'tests', 'fixtures', 'manifest.json');
const OUT_DIR = path.join(ROOT, 'tests', 'g1');
const REPORT_MD = path.join(OUT_DIR, 'G1-REPORT.md');
const REPORT_JSON = path.join(OUT_DIR, 'g1-report.json');

const FIXTURE_IDS = Array.from({ length: 13 }, (_, i) => `F${String(i + 1).padStart(2, '0')}`);

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function readJsonSafe(filePath) {
  try {
    return readJson(filePath);
  } catch {
    return null;
  }
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function gitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function packageVersion(relPath) {
  const pkg = readJsonSafe(path.join(ROOT, relPath, 'package.json'));
  return pkg?.version ?? 'unknown';
}

// Parser and compiler versions are constants exported by @bc/migration-core.
// Prefer a real import so the report proves the export exists; fall back to
// reading the constant declarations, then to the package version.
async function migrationCoreVersions() {
  try {
    const mod = await import(pathToFileURL(path.join(ROOT, 'packages/migration-core/src/index.ts')).href);
    if (typeof mod.PARSER_VERSION === 'string' && typeof mod.COMPILER_VERSION === 'string') {
      return {
        parser_version: mod.PARSER_VERSION,
        compiler_version: mod.COMPILER_VERSION,
        source: 'exported constants from @bc/migration-core',
      };
    }
  } catch {
    // Fall through to source inspection.
  }
  const typesSrc = readFileSync(path.join(ROOT, 'packages/migration-core/src/types.ts'), 'utf8');
  const compileSrc = readFileSync(
    path.join(ROOT, 'packages/migration-core/src/mapping/compile.ts'),
    'utf8',
  );
  const parser = /export const PARSER_VERSION = '([^']+)'/.exec(typesSrc)?.[1];
  const compiler = /export const COMPILER_VERSION = '([^']+)'/.exec(compileSrc)?.[1];
  if (parser !== undefined && compiler !== undefined) {
    return {
      parser_version: parser,
      compiler_version: compiler,
      source: 'constant declarations in packages/migration-core/src (import failed)',
    };
  }
  const version = packageVersion('packages/migration-core');
  return {
    parser_version: version,
    compiler_version: version,
    source: 'package version; no exported version constants found',
  };
}

// ---------------------------------------------------------------- vitest json

function suiteAssertions(suite) {
  if (Array.isArray(suite.assertionResults)) return suite.assertionResults;
  return [];
}

function collectTestResults(vitestJson) {
  const suites = Array.isArray(vitestJson?.testResults) ? vitestJson.testResults : [];
  const assertions = [];
  for (const suite of suites) {
    const file = typeof suite.name === 'string' ? suite.name : '';
    for (const assertion of suiteAssertions(suite)) {
      assertions.push({
        file,
        title: assertion.title ?? assertion.fullName ?? '',
        status: assertion.status ?? 'unknown',
      });
    }
    if (suiteAssertions(suite).length === 0 && suite.status === 'failed') {
      assertions.push({ file, title: '(suite failed)', status: 'failed' });
    }
  }
  return { assertions, suiteCount: suites.length };
}

const FILE_FIXTURE = /^f(\d{1,2})\.test\.ts$/i;
const TITLE_FIXTURE = /^F(\d{1,2})\b/;

function fixtureIdsFor(assertion) {
  const ids = new Set();
  const base = path.basename(assertion.file);
  const fileMatch = FILE_FIXTURE.exec(base);
  if (fileMatch !== null) ids.add(`F${fileMatch[1].padStart(2, '0')}`);
  const titleMatch = TITLE_FIXTURE.exec(assertion.title.trim());
  if (titleMatch !== null) ids.add(`F${titleMatch[1].padStart(2, '0')}`);
  return [...ids];
}

// ---------------------------------------------------------------- fixtures

function fixtureDigest(manifest, fixtureId) {
  const prefix = `tests/fixtures/imports/${fixtureId.toLowerCase()}_`;
  const entries = Object.entries(manifest.files ?? {})
    .filter(([file]) => file.startsWith(prefix))
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return null;
  const material = entries.map(([file, meta]) => `${file} ${meta.sha256}\n`).join('');
  return sha256Hex(material);
}

// ---------------------------------------------------------------- records

function readRecords() {
  if (!existsSync(RECORDS_PATH)) return [];
  return readFileSync(RECORDS_PATH, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { parse_error: true, raw: line.slice(0, 200) };
      }
    });
}

function mismatchRows(records) {
  const rows = [];
  let silentLoss = 0;
  for (const record of records) {
    if (record.parse_error === true) {
      rows.push({ fixture: 'unknown', import_id: null, reason: 'unparseable record line' });
      continue;
    }
    const sum = record.imported + record.quarantined + record.explicitly_skipped;
    if (record.parsed !== sum) {
      const delta = record.parsed - sum;
      silentLoss += Math.max(0, delta);
      rows.push({
        fixture: record.fixture ?? 'unknown',
        import_id: record.import_id ?? null,
        parsed: record.parsed,
        imported: record.imported,
        quarantined: record.quarantined,
        explicitly_skipped: record.explicitly_skipped,
        delta,
      });
    }
  }
  return { rows, silentLoss };
}

// ---------------------------------------------------------------- report

async function main() {
  const problems = [];
  const warnings = [];

  const manifest = readJsonSafe(MANIFEST_PATH);
  if (manifest === null) problems.push('tests/fixtures/manifest.json missing or invalid');

  const vitestJson = readJsonSafe(VITEST_PATH);
  if (vitestJson === null) {
    problems.push('.tmp/g1/vitest.json missing or invalid; vitest did not produce results');
  }
  const { assertions, suiteCount } = vitestJson === null
    ? { assertions: [], suiteCount: 0 }
    : collectTestResults(vitestJson);
  if (vitestJson !== null && assertions.length === 0) {
    problems.push('vitest JSON contained no test assertions');
  }

  const failedAssertions = assertions.filter((a) => a.status === 'failed');
  for (const failed of failedAssertions) {
    problems.push(`test failed: ${path.basename(failed.file)} :: ${failed.title}`);
  }

  // Per-fixture evidence: F01-F13 need at least one recorded passing test and
  // zero failures. Results come only from the vitest JSON.
  const fixtureEvidence = new Map();
  for (const id of FIXTURE_IDS) fixtureEvidence.set(id, { passed: 0, failed: 0, titles: [] });
  for (const assertion of assertions) {
    for (const id of fixtureIdsFor(assertion)) {
      const entry = fixtureEvidence.get(id);
      if (entry === undefined) continue;
      if (assertion.status === 'passed') entry.passed += 1;
      if (assertion.status === 'failed') {
        entry.failed += 1;
        entry.titles.push(assertion.title);
      }
    }
  }
  const fixtureRows = FIXTURE_IDS.map((id) => {
    const evidence = fixtureEvidence.get(id);
    const digest = manifest === null ? null : fixtureDigest(manifest, id);
    let verdict = 'FAIL';
    if (evidence.failed > 0) verdict = 'FAIL';
    else if (evidence.passed > 0) verdict = 'PASS';
    else problems.push(`no recorded test for ${id}`);
    return { id, sha256: digest, passed: evidence.passed, failed: evidence.failed, verdict };
  });

  const records = readRecords();
  if (records.length === 0) warnings.push('records.jsonl is empty; no import reconciliation was recorded');
  const { rows: mismatchList, silentLoss } = mismatchRows(records);
  if (mismatchList.length > 0) {
    problems.push(`${mismatchList.length} import(s) failed row reconciliation`);
  }

  const stress = readJsonSafe(STRESS_PATH);
  const stressAssertion = assertions.find((a) => a.file.includes('stress-100k'));
  let stressVerdict = 'not run';
  if (stressAssertion !== undefined) {
    stressVerdict = stressAssertion.status === 'passed' ? 'PASS' : 'FAIL';
    if (stressAssertion.status === 'failed') problems.push('stress-100k test failed');
  } else {
    problems.push('no recorded stress-100k test result');
  }
  if (stress === null) {
    problems.push('stress run metrics missing (.tmp/g1/stress.json)');
    stressVerdict = 'FAIL';
  }

  const replayAssertions = assertions.filter(
    (a) => a.file.includes('restart-replay') || a.file.includes('import-worker.test'),
  );

  const f10Records = records.filter((r) => r.fixture === 'F10');
  const versions = await migrationCoreVersions();
  const verdict = problems.length === 0 ? 'PASS' : 'FAIL';

  const stamp = new Date().toISOString();
  const report = {
    gate: 'G1',
    generated_at: stamp,
    git_sha: gitSha(),
    node_version: process.version,
    parser_version: versions.parser_version,
    compiler_version: versions.compiler_version,
    version_source: versions.source,
    package_versions: {
      '@bc/migration-core': packageVersion('packages/migration-core'),
      '@bc/import-worker': packageVersion('workers/import-worker'),
      '@bc/api': packageVersion('apps/api'),
      '@bc/db': packageVersion('packages/db'),
      vitest: readJsonSafe(path.join(ROOT, 'package.json'))?.devDependencies?.vitest ?? 'unknown',
    },
    vitest_suites: suiteCount,
    assertions_total: assertions.length,
    assertions_failed: failedAssertions.length,
    fixtures: fixtureRows,
    recorded_imports: records.length,
    stress: {
      verdict: stressVerdict,
      ...(stress ?? {}),
    },
    restart_replay: replayAssertions.map((a) => ({
      file: path.basename(a.file),
      title: a.title,
      status: a.status,
    })),
    two_tenant_isolation: {
      fixture: 'F10',
      recorded_imports: f10Records.length,
      imports: f10Records.map((r) => ({
        import_id: r.import_id,
        state: r.state,
        parsed: r.parsed,
        imported: r.imported,
        quarantined: r.quarantined,
        explicitly_skipped: r.explicitly_skipped,
        relations_created: r.relations_created,
        unresolved_relations: r.unresolved_relations,
      })),
    },
    mismatches: mismatchList,
    silent_loss_rows: silentLoss,
    warnings,
    problems,
    verdict,
  };

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(REPORT_JSON, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(REPORT_MD, renderMarkdown(report), 'utf8');

  console.log(`G1 verdict: ${verdict}`);
  for (const problem of problems) console.log(`  FAIL: ${problem}`);
  for (const warning of warnings) console.log(`  note: ${warning}`);
  console.log(`report: ${path.relative(ROOT, REPORT_MD)}`);
  process.exit(verdict === 'PASS' ? 0 : 1);
}

function renderMarkdown(report) {
  const lines = [];
  lines.push('# G1 gate report');
  lines.push('');
  lines.push(`- Date (UTC): ${report.generated_at}`);
  lines.push(`- Git SHA: ${report.git_sha}`);
  lines.push(`- Node: ${report.node_version}`);
  lines.push(`- Parser version: ${report.parser_version}`);
  lines.push(`- Compiler version: ${report.compiler_version}`);
  lines.push(`- Version source: ${report.version_source}`);
  lines.push(`- Vitest suites: ${report.vitest_suites}, assertions: ${report.assertions_total}, failed: ${report.assertions_failed}`);
  lines.push('');
  lines.push('## Package versions');
  lines.push('');
  lines.push('| package | version |');
  lines.push('| --- | --- |');
  for (const [name, version] of Object.entries(report.package_versions)) {
    lines.push(`| ${name} | ${version} |`);
  }
  lines.push('');
  lines.push('## Fixtures F01 to F13');
  lines.push('');
  lines.push('| fixture | sha256 (fixture files) | recorded tests passed | failed | verdict |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const row of report.fixtures) {
    lines.push(`| ${row.id} | ${row.sha256 ?? 'none'} | ${row.passed} | ${row.failed} | ${row.verdict} |`);
  }
  lines.push('');
  lines.push('## Stress run');
  lines.push('');
  if (report.stress.verdict === 'not run') {
    lines.push('Stress test did not run.');
  } else {
    lines.push(`- Verdict: ${report.stress.verdict}`);
    lines.push(`- Rows: ${report.stress.rows ?? 'unknown'}`);
    lines.push(`- Seconds: ${report.stress.seconds ?? 'unknown'}`);
    lines.push(`- Peak RSS delta MB: ${report.stress.peak_rss_delta_mb ?? 'unknown'}`);
    lines.push(`- Import id: ${report.stress.import_id ?? 'unknown'}`);
  }
  lines.push('');
  lines.push('## Restart and replay');
  lines.push('');
  if (report.restart_replay.length === 0) {
    lines.push('No restart or replay test results recorded.');
  } else {
    lines.push('| test | status |');
    lines.push('| --- | --- |');
    for (const item of report.restart_replay) {
      lines.push(`| ${item.file}: ${item.title} | ${item.status} |`);
    }
  }
  lines.push('');
  lines.push('## Two-tenant isolation (F10)');
  lines.push('');
  lines.push(`Recorded imports: ${report.two_tenant_isolation.recorded_imports}`);
  for (const item of report.two_tenant_isolation.imports) {
    lines.push(
      `- ${item.import_id}: state ${item.state}, parsed ${item.parsed}, imported ${item.imported}, ` +
        `quarantined ${item.quarantined}, skipped ${item.explicitly_skipped}, ` +
        `relations ${item.relations_created}, unresolved ${item.unresolved_relations}`,
    );
  }
  lines.push('');
  lines.push('## Reconciliation mismatches');
  lines.push('');
  if (report.mismatches.length === 0) {
    lines.push('No mismatches. Every recorded import satisfies parsed = imported + quarantined + skipped.');
  } else {
    lines.push('| fixture | import_id | parsed | imported | quarantined | skipped | delta |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const row of report.mismatches) {
      lines.push(
        `| ${row.fixture} | ${row.import_id ?? '-'} | ${row.parsed ?? '-'} | ${row.imported ?? '-'} | ` +
          `${row.quarantined ?? '-'} | ${row.explicitly_skipped ?? '-'} | ${row.delta ?? '-'} |`,
      );
    }
  }
  lines.push('');
  lines.push(`silent loss rows: ${report.silent_loss_rows}`);
  lines.push('');
  if (report.warnings.length > 0) {
    lines.push('## Notes');
    lines.push('');
    for (const warning of report.warnings) lines.push(`- ${warning}`);
    lines.push('');
  }
  if (report.problems.length > 0) {
    lines.push('## Failures');
    lines.push('');
    for (const problem of report.problems) lines.push(`- ${problem}`);
    lines.push('');
  }
  lines.push(`## Verdict: ${report.verdict}`);
  lines.push('');
  return lines.join('\n');
}

await main();
