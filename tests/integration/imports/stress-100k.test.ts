import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { REPO_ROOT } from '../../../packages/db/src/env.ts';
import {
  createImportHarness,
  expectDispositionSum,
  importToComplete,
  objectCountOfType,
  type ImportHarness,
  type ImportSession,
  type UploadFile,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

// G1 stress evidence: a generated 100,000 row contacts CSV driven through the
// full API and worker pipeline. The file is written under .tmp at run time and
// never committed. Skipped unless G1_STRESS=1 so ordinary integration runs do
// not pay for it.

const RUN = process.env.G1_STRESS === '1';
const ROWS = 100_000;
const BATCH_SIZE = 1_000;
const RSS_LIMIT_BYTES = 600 * 1024 * 1024;
const TEST_TIMEOUT_MS = 10 * 60 * 1000;

const CSV_PATH = path.join(REPO_ROOT, '.tmp', 'qa', 'stress-100k-contacts.csv');
const STRESS_REPORT_PATH = path.join(REPO_ROOT, '.tmp', 'g1', 'stress.json');

function buildCsv(): string {
  const lines = ['contact_id,Full Name,Email'];
  for (let i = 0; i < ROWS; i += 1) {
    lines.push(`st-${i},Stress User ${i},stress${i}@example.com`);
  }
  return `${lines.join('\n')}\n`;
}

let h: ImportHarness;
let s: ImportSession;
let file: UploadFile;

describe.skipIf(!RUN)('G1 stress: 100,000 row import', () => {
  beforeAll(async () => {
    await mkdir(path.dirname(CSV_PATH), { recursive: true });
    await writeFile(CSV_PATH, buildCsv(), 'utf8');
    const bytes = new Uint8Array(await readFile(CSV_PATH));
    file = { bytes, filename: 'stress-100k-contacts.csv' };
    h = await createImportHarness({ slugs: ['stress-100k'], batchSize: BATCH_SIZE });
    s = h.session('stress-100k');
  }, 120_000);

  afterAll(async () => {
    await h.close();
  });

  it(
    'imports every row to COMPLETE with bounded memory',
    async () => {
      const rssBefore = process.memoryUsage().rss;
      const peak = { rss: rssBefore };
      const sampler = setInterval(() => {
        const rss = process.memoryUsage().rss;
        if (rss > peak.rss) peak.rss = rss;
      }, 50);
      const started = Date.now();
      const result = await importToComplete(h, s, file, (artifactId) =>
        ir({
          artifactId,
          table: 'stress-100k-contacts',
          targetType: 'contact',
          key: ['email'],
          fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
        }),
      ).finally(() => clearInterval(sampler));
      const elapsedMs = Date.now() - started;
      const rssDelta = peak.rss - rssBefore;

      await mkdir(path.dirname(STRESS_REPORT_PATH), { recursive: true });
      await writeFile(
        STRESS_REPORT_PATH,
        `${JSON.stringify({
          rows: ROWS,
          seconds: Math.round(elapsedMs) / 1000,
          elapsed_ms: elapsedMs,
          peak_rss_delta_mb: Math.round((rssDelta / (1024 * 1024)) * 100) / 100,
          import_id: result.importId,
          recorded_at: new Date().toISOString(),
        })}\n`,
        'utf8',
      );

      expect(result.status.state).toBe('COMPLETE');
      expect(result.reconciliation.parsed).toBe(ROWS);
      expect(result.reconciliation.imported).toBe(ROWS);
      expect(result.reconciliation.quarantined).toBe(0);
      expect(result.reconciliation.explicitly_skipped).toBe(0);
      expectDispositionSum(result.reconciliation);
      expect(result.reconciliation.complete).toBe(true);

      expect(await objectCountOfType(h, s.tenant.tenantId, 'contact')).toBe(ROWS);
      const { rows: lineageRows } = await h.db.asTenant(s.tenant.tenantId, (client) =>
        client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM public.source_row_lineage WHERE import_id = $1',
          [result.importId],
        ),
      );
      expect(lineageRows[0]?.n).toBe(ROWS);
      const { rows: stagingRows } = await h.db.asTenant(s.tenant.tenantId, (client) =>
        client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM public.staging_rows WHERE import_id = $1',
          [result.importId],
        ),
      );
      expect(stagingRows[0]?.n).toBe(ROWS);

      expect(rssDelta).toBeLessThan(RSS_LIMIT_BYTES);
    },
    TEST_TIMEOUT_MS,
  );
});
