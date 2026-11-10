import { describe, expect, it } from 'vitest';

import { parseArtifact, profileArtifact, type ImportLimits, type SourceRow } from '../src/index.ts';
import { buildZip } from './helpers/zip-builder.ts';

const LIMITS: ImportLimits = {
  maxBytes: 16 * 1024 * 1024,
  maxDecompressedBytes: 64 * 1024 * 1024,
  maxRows: 100_000,
  maxNestingDepth: 8,
};

const WORKBOOK_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';

const RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" ' +
  'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
  'Target="worksheets/sheet1.xml"/></Relationships>';

const SHARED_STRINGS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">' +
  '<si><t>Name</t></si><si><t>Email</t></si><si><t>Alice</t></si>' +
  '<si><r><t>alice</t></r><r><t>@x.example</t></r></si></sst>';

const SHEET_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<sheetData>' +
  '<row r="1">' +
  '<c r="A1" t="s"><v>0</v></c>' +
  '<c r="B1" t="s"><v>1</v></c>' +
  '<c r="C1" t="inlineStr"><is><t>Score</t></is></c>' +
  '<c r="D1" t="inlineStr"><is><t>Active</t></is></c>' +
  '<c r="E1" t="inlineStr"><is><t>Calc</t></is></c>' +
  '</row>' +
  '<row r="2">' +
  '<c r="A2" t="s"><v>2</v></c>' +
  '<c r="B2" t="s"><v>3</v></c>' +
  '<c r="C2"><v>42</v></c>' +
  '<c r="D2" t="b"><v>1</v></c>' +
  '<c r="E2"><f>1+1</f><v>2</v></c>' +
  '</row>' +
  '</sheetData></worksheet>';

function minimalXlsx(): Uint8Array {
  return buildZip([
    { name: 'xl/workbook.xml', data: WORKBOOK_XML },
    { name: 'xl/_rels/workbook.xml.rels', data: RELS_XML },
    { name: 'xl/sharedStrings.xml', data: SHARED_STRINGS_XML },
    { name: 'xl/worksheets/sheet1.xml', data: SHEET_XML },
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
  ]);
}

async function rowsOf(table: { rows: AsyncIterable<SourceRow> }): Promise<SourceRow[]> {
  const rows: SourceRow[] = [];
  for await (const row of table.rows) rows.push(row);
  return rows;
}

describe('parseArtifact XLSX', () => {
  it('reads cached values from a minimal workbook', async () => {
    const parsed = await parseArtifact({
      bytes: minimalXlsx(),
      filename: 'book.xlsx',
      limits: LIMITS,
    });
    expect(parsed.tables).toHaveLength(1);
    const table = parsed.tables[0]!;
    expect(table.key).toBe('Data');
    expect(table.columns).toEqual(['Name', 'Email', 'Score', 'Active', 'Calc']);
    const rows = await rowsOf(table);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      row_number: 1,
      values: {
        Name: 'Alice',
        Email: 'alice@x.example',
        Score: '42',
        Active: 'true',
        Calc: '2',
      },
    });
  });

  it('profiles the workbook with scalar types only', async () => {
    const parsed = await parseArtifact({
      bytes: minimalXlsx(),
      filename: 'book.xlsx',
      limits: LIMITS,
    });
    const profile = await profileArtifact(parsed);
    const table = profile.tables[0]!;
    expect(table.row_count).toBe(1);
    const score = table.columns.find((c) => c.name === 'Score')!;
    expect(score.inferred_type).toBe('integer');
    const active = table.columns.find((c) => c.name === 'Active')!;
    expect(active.inferred_type).toBe('boolean');
    const email = table.columns.find((c) => c.name === 'Email')!;
    expect(email.inferred_type).toBe('email');
  });
});
