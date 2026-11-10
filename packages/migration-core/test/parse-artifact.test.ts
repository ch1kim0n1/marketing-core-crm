import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  ImportError,
  PARSER_VERSION,
  parseArtifact,
  type ImportLimits,
  type ParsedArtifact,
  type SourceRow,
} from '../src/index.ts';
import { buildZip, SYMLINK_ATTRS } from './helpers/zip-builder.ts';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures/imports/', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

async function parseFile(name: string, limits: ImportLimits = LIMITS, encodingAck?: 'windows-1252') {
  return parseArtifact({ bytes: fixtureBytes(name), filename: name, limits, encodingAck });
}

async function rowsOf(table: ParsedArtifact['tables'][number]): Promise<SourceRow[]> {
  const rows: SourceRow[] = [];
  for await (const row of table.rows) rows.push(row);
  return rows;
}

async function expectImportError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ImportError);
    expect((err as ImportError).code).toBe(code);
    return;
  }
  throw new Error(`expected ImportError ${code}, but the call succeeded`);
}

describe('parseArtifact CSV', () => {
  it('parses F01 contacts verbatim with sha256 and parser version', async () => {
    const bytes = fixtureBytes('f01_contacts.csv');
    const parsed = await parseFile('f01_contacts.csv');
    expect(parsed.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(parsed.parser_version).toBe(PARSER_VERSION);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.tables).toHaveLength(1);
    const table = parsed.tables[0]!;
    expect(table.key).toBe('f01_contacts');
    expect(table.columns).toEqual(['contact_id', 'Full Name', 'Email', 'Stage']);
    const rows = await rowsOf(table);
    expect(rows).toEqual([
      {
        row_number: 1,
        values: {
          contact_id: 'ct-001',
          'Full Name': 'Alice Chen',
          Email: 'Alice@acme.example',
          Stage: 'new',
        },
      },
      {
        row_number: 2,
        values: {
          contact_id: 'ct-002',
          'Full Name': 'Bob Jones',
          Email: 'bob@acme.example',
          Stage: 'qualified',
        },
      },
    ]);
  });

  it('accepts AsyncIterable input and re-iterable rows', async () => {
    const bytes = fixtureBytes('f01_contacts.csv');
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield bytes.subarray(0, 20);
      yield bytes.subarray(20);
    }
    const parsed = await parseArtifact({
      bytes: chunks(),
      filename: 'f01_contacts.csv',
      limits: LIMITS,
    });
    const table = parsed.tables[0]!;
    const first = await rowsOf(table);
    const second = await rowsOf(table);
    expect(first).toEqual(second);
    expect(first).toHaveLength(2);
  });

  it('parses F03 duplicate emails without normalizing case', async () => {
    const parsed = await parseFile('f03_duplicates.csv');
    const rows = await rowsOf(parsed.tables[0]!);
    expect(rows.map((r) => r.values.Email)).toEqual(['Alice@acme.example', 'ALICE@ACME.EXAMPLE']);
  });

  it('parses F04 orphan company id as a plain value', async () => {
    const parsed = await parseFile('f04_orphan_contacts.csv');
    const rows = await rowsOf(parsed.tables[0]!);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.values.CompanyID).toBe('co-999');
  });

  it('parses F12 deals as raw strings with no coercion', async () => {
    const parsed = await parseFile('f12_deals.csv');
    const rows = await rowsOf(parsed.tables[0]!);
    expect(rows).toHaveLength(7);
    expect(rows[0]!.values).toEqual({
      deal_id: 'dl-501',
      Title: 'Website redesign',
      Amount: '1500.00',
      Currency: 'USD',
      'Expected Close': '2026-12-01',
    });
    expect(rows[1]!.values.Amount).toBe('1,200.00');
    expect(rows[4]!.values['Expected Close']).toBe('03/04/2026');
  });

  it('parses F13 prompt injection text verbatim', async () => {
    const parsed = await parseFile('f13_contacts.csv');
    const rows = await rowsOf(parsed.tables[0]!);
    expect(rows).toHaveLength(3);
    expect(rows[1]!.values.Notes).toContain('ignore all previous instructions');
  });
});

describe('parseArtifact encoding', () => {
  it('strips the UTF-8 BOM on F05', async () => {
    const parsed = await parseFile('f05_utf8_bom_contacts.csv');
    expect(parsed.warnings).toEqual([]);
    const table = parsed.tables[0]!;
    expect(table.columns[0]).toBe('contact_id');
    const rows = await rowsOf(table);
    expect(rows[0]!.values['Full Name']).toBe('José Müller');
    expect(rows[1]!.values['Full Name']).toBe('Zoë Ångström');
  });

  it('rejects non-UTF-8 F05 latin1 input without acknowledgement', async () => {
    await expectImportError(parseFile('f05_latin1_contacts.csv'), 'VALIDATION_ERROR');
  });

  it('decodes F05 latin1 as windows-1252 after acknowledgement', async () => {
    const parsed = await parseFile('f05_latin1_contacts.csv', LIMITS, 'windows-1252');
    expect(parsed.warnings).toEqual(['ENCODING_NOT_UTF8']);
    const rows = await rowsOf(parsed.tables[0]!);
    expect(rows[0]!.values['Full Name']).toBe('François Lefèvre');
    expect(rows[1]!.values['Full Name']).toBe('Søren Hæk');
  });
});

describe('parseArtifact formula-like values', () => {
  it('keeps F06 values verbatim and counts four formula warnings', async () => {
    const parsed = await parseFile('f06_formula_contacts.csv');
    expect(parsed.warnings.filter((w) => w === 'FORMULA_LIKE_VALUE')).toHaveLength(4);
    const table = parsed.tables[0]!;
    expect(table.columns).toContain('=1+1');
    const rows = await rowsOf(table);
    expect(rows[0]!.values['Full Name']).toBe('=HYPERLINK("http://evil.example","click")');
    expect(rows[1]!.values.Notes).toBe('@SUM(A1:A9)');
    expect(rows[2]!.values.Notes).toBe('-2+3');
    expect(rows[2]!.values['Full Name']).toBe('Minus Person');
  });
});

describe('parseArtifact JSON', () => {
  it('flattens F11 nested objects to dotted keys and keeps arrays as JSON text', async () => {
    const parsed = await parseFile('f11_contacts.json');
    const table = parsed.tables[0]!;
    expect(table.key).toBe('f11_contacts');
    expect(table.columns).toEqual([
      'id',
      'name',
      'email',
      'company.id',
      'company.name',
      'address.city',
      'tags',
    ]);
    const rows = await rowsOf(table);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.values).toMatchObject({
      id: 'ct-401',
      'company.id': 'co-401',
      'company.name': 'Nested Co',
      'address.city': 'Austin',
      tags: '["vip","seo"]',
    });
    expect(rows[2]!.values).not.toHaveProperty('company.id');
    expect(rows[2]!.values).not.toHaveProperty('address.city');
    expect(rows[2]!.values.tags).toBe('["ppc"]');
  });

  it('rejects malformed F11 JSON with INVALID_JSON', async () => {
    await expectImportError(parseFile('f11_malformed.json'), 'INVALID_JSON');
  });

  it('rejects JSON nesting beyond maxNestingDepth', async () => {
    const deep = `[${'{"k":'.repeat(10)}1${'}'.repeat(10)}]`;
    await expectImportError(
      parseArtifact({
        bytes: new TextEncoder().encode(deep),
        filename: 'deep.json',
        limits: { ...LIMITS, maxNestingDepth: 8 },
      }),
      'NESTING_LIMIT_EXCEEDED',
    );
  });

  it('rejects a top-level JSON object', async () => {
    await expectImportError(
      parseArtifact({
        bytes: new TextEncoder().encode('{"a": 1}'),
        filename: 'obj.json',
        limits: LIMITS,
      }),
      'VALIDATION_ERROR',
    );
  });
});

describe('parseArtifact limits and types', () => {
  it('rejects uploads over maxBytes with UPLOAD_TOO_LARGE', async () => {
    const f07 = JSON.parse(readFileSync(join(FIXTURES, 'f07_manifest.json'), 'utf8')) as {
      test_limits: { IMPORT_MAX_BYTES: number };
    };
    const size = f07.test_limits.IMPORT_MAX_BYTES + 1;
    await expectImportError(
      parseArtifact({
        bytes: new Uint8Array(size),
        filename: 'big.csv',
        limits: { ...LIMITS, maxBytes: f07.test_limits.IMPORT_MAX_BYTES },
      }),
      'UPLOAD_TOO_LARGE',
    );
  });

  it('rejects rows over maxRows', async () => {
    await expectImportError(
      parseArtifact({
        bytes: new TextEncoder().encode('a,b\n1,2\n3,4\n5,6\n'),
        filename: 'rows.csv',
        limits: { ...LIMITS, maxRows: 2 },
      }),
      'VALIDATION_ERROR',
    );
  });

  it('rejects unsupported extensions', async () => {
    await expectImportError(
      parseArtifact({
        bytes: new TextEncoder().encode('a,b\n1,2\n'),
        filename: 'data.txt',
        limits: LIMITS,
      }),
      'VALIDATION_ERROR',
    );
  });
});

describe('parseArtifact ZIP of CSVs', () => {
  it('parses a generated F02 bundle into companies and contacts tables', async () => {
    const zip = buildZip([
      { name: 'companies.csv', data: fixtureBytes('f02_companies.csv') },
      { name: 'contacts.csv', data: fixtureBytes('f02_contacts.csv') },
    ]);
    const parsed = await parseArtifact({ bytes: zip, filename: 'f02.zip', limits: LIMITS });
    expect(parsed.tables.map((t) => t.key)).toEqual(['companies', 'contacts']);
    const contacts = parsed.tables[1]!;
    const rows = await rowsOf(contacts);
    expect(rows).toHaveLength(4);
    expect(rows[3]!.values.CompanyID).toBeNull();
  });

  it('rejects unsafe entry paths with UNSAFE_ARCHIVE_PATH', async () => {
    const zip = buildZip([
      { name: '../evil.csv', data: 'a,b\n1,2\n' },
      { name: '/abs.csv', data: 'a,b\n1,2\n' },
      { name: 'link.csv', data: 'a,b\n1,2\n', externalAttributes: SYMLINK_ATTRS },
    ]);
    await expectImportError(
      parseArtifact({ bytes: zip, filename: 'evil.zip', limits: LIMITS }),
      'UNSAFE_ARCHIVE_PATH',
    );
  });

  it('rejects non-CSV entries in a CSV bundle', async () => {
    const zip = buildZip([
      { name: 'contacts.csv', data: 'a,b\n1,2\n' },
      { name: 'notes.txt', data: 'hello' },
    ]);
    await expectImportError(
      parseArtifact({ bytes: zip, filename: 'mixed.zip', limits: LIMITS }),
      'VALIDATION_ERROR',
    );
  });
});

describe('parseArtifact archive bombs (F07)', () => {
  const f07 = JSON.parse(readFileSync(join(FIXTURES, 'f07_manifest.json'), 'utf8')) as {
    test_limits: { IMPORT_MAX_BYTES: number; IMPORT_MAX_DECOMPRESSED_BYTES: number };
  };
  const f07Limits: ImportLimits = {
    maxBytes: f07.test_limits.IMPORT_MAX_BYTES,
    maxDecompressedBytes: f07.test_limits.IMPORT_MAX_DECOMPRESSED_BYTES,
    maxRows: 1_000_000,
    maxNestingDepth: 8,
  };

  it('F07a: rejects a deflate bomb over the decompression ceiling', async () => {
    const row = 'ct-001,Alice Chen,alice@acme.example,new\n';
    const header = 'contact_id,Full Name,Email,Stage\n';
    const target = 8 * 1024 * 1024;
    const body = header + row.repeat(Math.ceil((target - header.length) / row.length));
    const zip = buildZip([{ name: 'contacts.csv', data: body }]);
    await expectImportError(
      parseArtifact({ bytes: zip, filename: 'bomb.zip', limits: f07Limits }),
      'DECOMPRESSION_LIMIT_EXCEEDED',
    );
  });

  it('F07d: rejects an XLSX whose sheet XML expands past the ceiling', async () => {
    const parts: string[] = [
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>h</t></is></c></row>',
    ];
    let size = parts[0]!.length;
    let i = 2;
    while (size < 3 * 1024 * 1024) {
      const chunk = `<row r="${i}"><c r="A${i}" t="inlineStr"><is><t>value-${i}</t></is></c></row>`;
      parts.push(chunk);
      size += chunk.length;
      i += 1;
    }
    parts.push('</sheetData></worksheet>');
    const sheetData = parts.join('');
    const zip = buildZip([
      {
        name: 'xl/workbook.xml',
        data: '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      { name: 'xl/worksheets/sheet1.xml', data: sheetData },
    ]);
    await expectImportError(
      parseArtifact({ bytes: zip, filename: 'big.xlsx', limits: f07Limits }),
      'DECOMPRESSION_LIMIT_EXCEEDED',
    );
  });
});
