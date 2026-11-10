import { collectBytes, decodeText } from './decode.ts';
import { parseCsvText, type CsvTable } from './csv.ts';
import { parseJsonText, type JsonTable } from './json.ts';
import { parseXlsxBytes } from './xlsx.ts';
import {
  readEntryBytes,
  readZipEntries,
  sha256Hex,
  type DecompressionBudget,
  type ZipEntry,
} from './zip.ts';
import {
  ImportError,
  PARSER_VERSION,
  type ImportLimits,
  type ParsedArtifact,
  type ParsedTable,
  type RowBudget,
  type SourceRow,
} from './types.ts';

export interface ParseArtifactInput {
  bytes: AsyncIterable<Uint8Array> | Uint8Array;
  filename: string;
  limits: ImportLimits;
  encodingAck?: 'windows-1252';
}

interface RawTable {
  key: string;
  columns: string[];
  rows: SourceRow[];
}

const FORMULA_PREFIXES = new Set(['=', '+', '-', '@', '\t', '\r']);
const WORKBOOK_ENTRY = 'xl/workbook.xml';

function fileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

function tableKeyFromFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function tableKeyFromEntryName(name: string): string {
  const normalized = name.replace(/\\/g, '/');
  const dot = normalized.lastIndexOf('.');
  return dot > 0 ? normalized.slice(0, dot) : normalized;
}

function sniffKind(bytes: Uint8Array): 'zip' | 'json' | 'text' {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const marker = bytes[2];
    if (marker === 3 || marker === 5 || marker === 7) return 'zip';
  }
  let i = 0;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) {
    i += 1;
  }
  if (i < bytes.length && (bytes[i] === 0x5b || bytes[i] === 0x7b)) return 'json';
  return 'text';
}

function isAppleDouble(name: string): boolean {
  if (name.startsWith('__MACOSX/')) return true;
  const base = name.split('/').pop() ?? name;
  return base.startsWith('._');
}

function toParsedTable(raw: RawTable): ParsedTable {
  const rows = raw.rows;
  return {
    key: raw.key,
    columns: raw.columns,
    rows: {
      [Symbol.asyncIterator]() {
        return (async function* () {
          for (const row of rows) yield row;
        })();
      },
    },
  };
}

async function parseSingleTextArtifact(
  bytes: Uint8Array,
  ext: string,
  filename: string,
  limits: ImportLimits,
  encodingAck: 'windows-1252' | undefined,
  rowBudget: RowBudget,
  warnings: string[],
): Promise<RawTable> {
  const { text, usedWindows1252 } = decodeText(bytes, encodingAck);
  if (usedWindows1252) warnings.push('ENCODING_NOT_UTF8');
  const key = tableKeyFromFilename(filename);
  if (ext === '.json') {
    const parsed: JsonTable = parseJsonText(text, limits.maxNestingDepth, rowBudget);
    return { key, columns: parsed.columns, rows: parsed.rows };
  }
  const parsed: CsvTable = parseCsvText(text, rowBudget);
  return { key, columns: parsed.columns, rows: parsed.rows };
}

async function parseCsvArchive(
  bytes: Uint8Array,
  entries: ZipEntry[],
  encodingAck: 'windows-1252' | undefined,
  limits: ImportLimits,
  rowBudget: RowBudget,
  warnings: string[],
): Promise<RawTable[]> {
  const budget: DecompressionBudget = { remaining: limits.maxDecompressedBytes };
  const tables: RawTable[] = [];
  for (const entry of entries) {
    if (entry.directory || isAppleDouble(entry.name)) continue;
    if (!entry.name.toLowerCase().endsWith('.csv')) {
      throw new ImportError(
        'VALIDATION_ERROR',
        `Archive entry "${entry.name}" is not a .csv file; only CSV bundles are supported`,
      );
    }
    const raw = await readEntryBytes(bytes, entry, budget);
    const table = await parseSingleTextArtifact(
      raw,
      '.csv',
      entry.name,
      limits,
      encodingAck,
      rowBudget,
      warnings,
    );
    table.key = tableKeyFromEntryName(entry.name);
    tables.push(table);
  }
  return tables;
}

export async function parseArtifact(input: ParseArtifactInput): Promise<ParsedArtifact> {
  const { limits } = input;
  const bytes = await collectBytes(input.bytes, limits.maxBytes);
  const sha256 = sha256Hex(bytes);
  const warnings: string[] = [];
  const rowBudget: RowBudget = { remaining: limits.maxRows };
  const ext = fileExtension(input.filename);
  const kind = sniffKind(bytes);

  let rawTables: RawTable[];
  if (ext === '.zip' || ext === '.xlsx') {
    if (kind !== 'zip') {
      throw new ImportError('VALIDATION_ERROR', `File content does not match the ${ext} extension`);
    }
    if (ext === '.xlsx') {
      const budget: DecompressionBudget = { remaining: limits.maxDecompressedBytes };
      const xlsxTables = await parseXlsxBytes(bytes, budget, rowBudget);
      rawTables = xlsxTables.map((t) => ({ key: t.key, columns: t.columns, rows: t.rows }));
    } else {
      const entries = readZipEntries(bytes);
      const hasWorkbook = entries.some((entry) => !entry.directory && entry.name === WORKBOOK_ENTRY);
      if (hasWorkbook) {
        const budget: DecompressionBudget = { remaining: limits.maxDecompressedBytes };
        const xlsxTables = await parseXlsxBytes(bytes, budget, rowBudget);
        rawTables = xlsxTables.map((t) => ({ key: t.key, columns: t.columns, rows: t.rows }));
      } else {
        rawTables = await parseCsvArchive(bytes, entries, input.encodingAck, limits, rowBudget, warnings);
      }
    }
  } else if (ext === '.json') {
    if (kind === 'zip') {
      throw new ImportError('VALIDATION_ERROR', 'File content does not match the .json extension');
    }
    rawTables = [
      await parseSingleTextArtifact(bytes, '.json', input.filename, limits, input.encodingAck, rowBudget, warnings),
    ];
  } else if (ext === '.csv') {
    if (kind === 'zip') {
      throw new ImportError('VALIDATION_ERROR', 'File content does not match the .csv extension');
    }
    rawTables = [
      await parseSingleTextArtifact(bytes, '.csv', input.filename, limits, input.encodingAck, rowBudget, warnings),
    ];
  } else {
    throw new ImportError(
      'VALIDATION_ERROR',
      `Unsupported file type "${ext === '' ? input.filename : ext}"; supported types are .csv, .json, .zip and .xlsx`,
    );
  }

  for (const table of rawTables) {
    for (const row of table.rows) {
      for (const value of Object.values(row.values)) {
        if (typeof value === 'string' && value.length > 0 && FORMULA_PREFIXES.has(value[0] ?? '')) {
          warnings.push('FORMULA_LIKE_VALUE');
        }
      }
    }
  }

  return {
    sha256,
    parser_version: PARSER_VERSION,
    tables: rawTables.map(toParsedTable),
    warnings,
  };
}
