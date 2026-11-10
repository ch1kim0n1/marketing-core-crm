import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildZip,
  SYMLINK_ATTRS,
} from '../../../packages/migration-core/test/helpers/zip-builder.ts';
import { loadFixture } from '../harness/fixtures.ts';
import {
  createImportHarness,
  errorCodeOf,
  importJobRow,
  importRowCounts,
  objectCountOfType,
  sha256Hex,
  stagingRowsOf,
  startImport,
  statusOf,
  type ImportHarness,
  type ImportSession,
  type UploadFile,
} from '../harness/imports.ts';

// F07 fixtures are generated at test time from f07_manifest.json: hostile
// archives and oversize uploads never touch the repository as binaries.

interface F07Limits {
  readonly IMPORT_MAX_BYTES: number;
  readonly IMPORT_MAX_DECOMPRESSED_BYTES: number;
}

interface F07Expected {
  readonly job_state?: string;
  readonly error_code?: string;
  readonly http_status?: number;
  readonly import_created?: boolean;
  readonly staging_rows?: number;
  readonly objects_imported?: number;
}

interface F07Case {
  readonly id: string;
  readonly generate: string;
  readonly expected: F07Expected;
}

interface F07Manifest {
  readonly fixture: string;
  readonly test_limits: F07Limits;
  readonly cases: readonly F07Case[];
}

const MIB = 1024 * 1024;

function caseById(manifest: F07Manifest, id: string): F07Case {
  const found = manifest.cases.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`f07_manifest.json has no case ${id}`);
  return found;
}

// F07a: one contacts.csv whose uncompressed size reaches 8 MiB, deflated.
// Rows repeat identically so the compressed artifact stays far under the
// IMPORT_MAX_BYTES upload ceiling and only the decompression budget can fail.
function buildDecompressionBomb(): Uint8Array {
  const target = 8 * MIB;
  const header = 'contact_id,Full Name,Email\n';
  const row = 'ct-1,Bulk Person,bulk@example.com\n';
  const rowBytes = Buffer.byteLength(row, 'utf8');
  const repeats = Math.ceil((target - Buffer.byteLength(header, 'utf8')) / rowBytes);
  const csv = header + row.repeat(repeats);
  return buildZip([{ name: 'contacts.csv', data: csv }]);
}

const SAFE_CSV = 'contact_id,Full Name,Email\nct-1,Ada Example,ada@example.com\n';

// F07b: three separate archives, one per unsafe entry kind. Each zip also
// carries a benign contacts.csv so only the hostile entry can fail the run.
function buildUnsafeZips(): Array<{ name: string; bytes: Uint8Array }> {
  return [
    {
      name: 'f07b_parent.zip',
      bytes: buildZip([
        { name: 'contacts.csv', data: SAFE_CSV },
        { name: '../evil.csv', data: 'evil' },
      ]),
    },
    {
      name: 'f07b_absolute.zip',
      bytes: buildZip([
        { name: 'contacts.csv', data: SAFE_CSV },
        { name: '/abs.csv', data: 'evil' },
      ]),
    },
    {
      name: 'f07b_symlink.zip',
      bytes: buildZip([
        { name: 'contacts.csv', data: SAFE_CSV },
        { name: 'link.csv', data: 'evil', externalAttributes: SYMLINK_ATTRS },
      ]),
    },
  ];
}

const WORKBOOK_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';

const WORKBOOK_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" ' +
  'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
  'Target="worksheets/sheet1.xml"/></Relationships>';

// F07d: minimal XLSX whose single sheet part decompresses past the ceiling.
// The payload is one oversized inline string, so the file itself stays tiny.
function buildOversizedSheet(): Uint8Array {
  const filler = 'x'.repeat(3 * MIB);
  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1">' +
    '<c r="A1" t="inlineStr"><is><t>contact_id</t></is></c>' +
    '<c r="B1" t="inlineStr"><is><t>Full Name</t></is></c>' +
    '<c r="C1" t="inlineStr"><is><t>Email</t></is></c>' +
    '</row>' +
    `<row r="2">` +
    '<c r="A2" t="inlineStr"><is><t>ct-1</t></is></c>' +
    '<c r="B2" t="inlineStr"><is><t>Name</t></is></c>' +
    `<c r="C2" t="inlineStr"><is><t>${filler}</t></is></c>` +
    '</row>' +
    '</sheetData></worksheet>';
  return buildZip([
    { name: 'xl/workbook.xml', data: WORKBOOK_XML },
    { name: 'xl/_rels/workbook.xml.rels', data: WORKBOOK_RELS_XML },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}

let h: ImportHarness;
let s: ImportSession;
let manifest: F07Manifest;

beforeAll(async () => {
  const fixture = await loadFixture('f07');
  const manifestFile = fixture.files.find((file) => file.name === 'f07_manifest.json');
  if (manifestFile === undefined) throw new Error('f07_manifest.json not found');
  manifest = JSON.parse(new TextDecoder().decode(manifestFile.bytes)) as F07Manifest;
  const limits = manifest.test_limits;
  h = await createImportHarness({
    slugs: ['f07'],
    importMaxBytes: limits.IMPORT_MAX_BYTES,
    workerLimits: {
      maxBytes: limits.IMPORT_MAX_BYTES,
      maxDecompressedBytes: limits.IMPORT_MAX_DECOMPRESSED_BYTES,
      maxRows: 1_000_000,
      maxNestingDepth: 8,
    },
  });
  s = h.session('f07');
});

afterAll(async () => {
  await h.close();
});

// Drives one generated artifact through upload, profile and failure, then
// asserts the manifest outcome: FAILED state, the declared error code, zero
// staging rows and zero imported objects.
async function expectFailedImport(file: UploadFile, expected: F07Expected): Promise<void> {
  expect(expected.job_state).toBe('FAILED');
  expect(expected.error_code).toBeDefined();
  expect(expected.staging_rows).toBe(0);
  expect(expected.objects_imported).toBe(0);

  const created = await startImport(h, s, file);
  const status = await statusOf(h, s, created.importId);
  expect(status.state).toBe(expected.job_state);

  const job = await importJobRow(h, s.tenant.tenantId, created.importId);
  const error = job.metadata.error as { code?: string } | undefined;
  expect(error?.code).toBe(expected.error_code);

  const staging = await stagingRowsOf(h, s.tenant.tenantId, created.importId);
  expect(staging).toHaveLength(expected.staging_rows ?? -1);
  expect(await objectCountOfType(h, s.tenant.tenantId, 'contact')).toBe(
    expected.objects_imported ?? -1,
  );
}

describe('F07 archive and size limits', () => {
  it('F07a fails a ZIP whose CSV expands past the decompression ceiling', async () => {
    const spec = caseById(manifest, 'F07a');
    const bytes = buildDecompressionBomb();
    await expectFailedImport(
      { bytes, filename: 'f07a_bundle.zip', sha256: sha256Hex(bytes) },
      spec.expected,
    );
  });

  it('F07b fails archives with traversal, absolute and symlink entries', async () => {
    const spec = caseById(manifest, 'F07b');
    expect(spec.expected.error_code).toBe('UNSAFE_ARCHIVE_PATH');
    for (const zip of buildUnsafeZips()) {
      await expectFailedImport(
        { bytes: zip.bytes, filename: zip.name, sha256: sha256Hex(zip.bytes) },
        spec.expected,
      );
    }
  });

  it('F07c rejects a declared upload over IMPORT_MAX_BYTES with 413', async () => {
    const spec = caseById(manifest, 'F07c');
    expect(spec.expected.http_status).toBe(413);
    expect(spec.expected.error_code).toBe('UPLOAD_TOO_LARGE');
    expect(spec.expected.import_created).toBe(false);

    const limits = manifest.test_limits;
    const before = await importRowCounts(h, s.tenant.tenantId);
    const res = await h.call(s, 'POST', '/v1/imports', {
      body: {
        filename: 'f07c_declared.csv',
        size_bytes: limits.IMPORT_MAX_BYTES + 1,
        sha256: sha256Hex('f07c declared oversize'),
      },
      idemKey: 'f07c-create',
    });
    expect(res.statusCode).toBe(spec.expected.http_status);
    expect(errorCodeOf(res)).toBe(spec.expected.error_code);
    expect(await importRowCounts(h, s.tenant.tenantId)).toEqual(before);
  });

  it('F07d fails an XLSX whose sheet XML expands past the ceiling', async () => {
    const spec = caseById(manifest, 'F07d');
    const bytes = buildOversizedSheet();
    await expectFailedImport(
      { bytes, filename: 'f07d_sheet.xlsx', sha256: sha256Hex(bytes) },
      spec.expected,
    );
  });
});
