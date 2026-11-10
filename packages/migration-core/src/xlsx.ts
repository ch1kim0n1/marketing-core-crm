import { ImportError, consumeRow, type RowBudget, type SourceRow } from './types.ts';
import { attrLocal, localName, tokenizeXml, type XmlEvent } from './xml.ts';
import {
  normalizeArchivePath,
  readZipEntries,
  streamEntry,
  type DecompressionBudget,
  type ZipEntry,
} from './zip.ts';

const WORKBOOK_PATH = 'xl/workbook.xml';
const RELS_PATH = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS_PATH = 'xl/sharedStrings.xml';

async function readPartText(
  bytes: Uint8Array,
  entry: ZipEntry,
  budget: DecompressionBudget,
): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    for await (const chunk of streamEntry(bytes, entry, budget)) {
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError('VALIDATION_ERROR', `Part "${entry.name}" is not valid UTF-8`);
  }
  return text;
}

function* xmlEvents(text: string, partName: string): Generator<XmlEvent, void, unknown> {
  try {
    yield* tokenizeXml(text);
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError('VALIDATION_ERROR', `Part "${partName}" is not well-formed XML`);
  }
}

interface SheetRef {
  name: string;
  rid: string;
}

function parseWorkbook(text: string): SheetRef[] {
  const sheets: SheetRef[] = [];
  for (const event of xmlEvents(text, WORKBOOK_PATH)) {
    if (event.type !== 'open' || localName(event.name) !== 'sheet') continue;
    const name = attrLocal(event.attrs, 'name');
    const rid = attrLocal(event.attrs, 'id');
    if (name === undefined || rid === undefined) {
      throw new ImportError('VALIDATION_ERROR', 'Workbook sheet is missing a name or relationship id');
    }
    sheets.push({ name, rid });
  }
  return sheets;
}

function parseWorkbookRels(text: string): Map<string, string> {
  const targets = new Map<string, string>();
  for (const event of xmlEvents(text, RELS_PATH)) {
    if (event.type !== 'open' || localName(event.name) !== 'relationship') continue;
    const id = attrLocal(event.attrs, 'Id');
    const type = attrLocal(event.attrs, 'Type') ?? '';
    const target = attrLocal(event.attrs, 'Target');
    if (id === undefined || target === undefined) continue;
    if (!type.toLowerCase().endsWith('/worksheet')) continue;
    targets.set(id, target);
  }
  return targets;
}

function resolvePartPath(target: string, byName: Map<string, ZipEntry>): ZipEntry {
  const candidates = target.startsWith('/')
    ? [normalizeArchivePath(target.slice(1))]
    : [normalizeArchivePath(`xl/${target}`), normalizeArchivePath(target)];
  for (const candidate of candidates) {
    const entry = byName.get(candidate);
    if (entry) return entry;
  }
  throw new ImportError('VALIDATION_ERROR', `Worksheet part for target "${target}" is missing`);
}

async function parseSharedStrings(
  bytes: Uint8Array,
  entry: ZipEntry | undefined,
  budget: DecompressionBudget,
): Promise<string[]> {
  if (!entry) return [];
  const text = await readPartText(bytes, entry, budget);
  const strings: string[] = [];
  let inSi = false;
  let inT = false;
  let inRPh = 0;
  let parts: string[] = [];
  for (const event of xmlEvents(text, SHARED_STRINGS_PATH)) {
    if (event.type === 'text') {
      if (inT) parts.push(event.text);
      continue;
    }
    const name = localName(event.name);
    if (event.type === 'open') {
      if (name === 'si') {
        inSi = true;
        parts = [];
      } else if (name === 'rph') {
        inRPh += 1;
      } else if (name === 't' && inSi && inRPh === 0) {
        inT = true;
      }
    } else {
      if (name === 't') inT = false;
      else if (name === 'rph' && inRPh > 0) inRPh -= 1;
      else if (name === 'si' && inSi) {
        strings.push(parts.join(''));
        inSi = false;
        inT = false;
      }
    }
  }
  return strings;
}

function columnIndexFromRef(ref: string): number | null {
  const match = /^([A-Za-z]+)/.exec(ref);
  if (!match) return null;
  let index = 0;
  for (const ch of (match[1] ?? '').toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index - 1;
}

export interface XlsxTable {
  key: string;
  columns: string[];
  rows: SourceRow[];
}

function parseWorksheet(
  text: string,
  sharedStrings: string[],
  rowBudget: RowBudget | undefined,
): { columns: string[]; rows: SourceRow[] } {
  const rows: SourceRow[] = [];
  let header: string[] | null = null;
  let dataRows = 0;

  interface CellState {
    col: number;
    type: string;
    vText: string | null;
    isText: string | null;
  }
  let rowCells: { col: number; value: string | null }[] | null = null;
  let cell: CellState | null = null;
  let inV = false;
  let inIs = false;
  let inIsT = false;
  let nextCol = 0;

  const flushCell = (): void => {
    if (!cell || !rowCells) {
      cell = null;
      return;
    }
    const t = cell.type;
    let value: string | null = null;
    if (t === 's') {
      const raw = cell.vText;
      const idx = raw === null || raw === '' ? Number.NaN : Number.parseInt(raw, 10);
      value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : null;
    } else if (t === 'inlinestr') {
      value = cell.isText;
    } else if (t === 'b') {
      value = cell.vText === '1' ? 'true' : cell.vText === '0' ? 'false' : cell.vText;
    } else {
      value = cell.vText;
    }
    rowCells.push({ col: cell.col, value });
    cell = null;
  };

  const flushRow = (): void => {
    flushCell();
    if (!rowCells || rowCells.length === 0) {
      rowCells = null;
      nextCol = 0;
      return;
    }
    let width = 0;
    for (const c of rowCells) {
      if (c.col + 1 > width) width = c.col + 1;
    }
    const vals: (string | null)[] = new Array<string | null>(width).fill(null);
    for (const c of rowCells) {
      vals[c.col] = c.value;
    }
    if (header === null) {
      header = vals.map((v) => (v === null ? '' : v));
    } else {
      if (width > header.length) {
        throw new ImportError('VALIDATION_ERROR', 'Worksheet row has more cells than the header row');
      }
      const values: Record<string, string | null> = {};
      for (let i = 0; i < header.length; i += 1) {
        const name = header[i];
        if (name === undefined) continue;
        values[name] = vals[i] ?? null;
      }
      dataRows += 1;
      consumeRow(rowBudget);
      rows.push({ row_number: dataRows, values });
    }
    rowCells = null;
    nextCol = 0;
  };

  for (const event of xmlEvents(text, 'worksheet')) {
    if (event.type === 'open') {
      const name = localName(event.name);
      if (name === 'row') {
        flushRow();
        rowCells = [];
        nextCol = 0;
      } else if (name === 'c' && rowCells) {
        flushCell();
        const ref = attrLocal(event.attrs, 'r');
        const fromRef = ref === undefined ? null : columnIndexFromRef(ref);
        const col = fromRef ?? nextCol;
        cell = {
          col,
          type: (attrLocal(event.attrs, 't') ?? 'n').toLowerCase(),
          vText: null,
          isText: null,
        };
        nextCol = col + 1;
      } else if (cell && name === 'v') {
        inV = true;
      } else if (cell && name === 'is') {
        inIs = true;
      } else if (cell && inIs && name === 't') {
        inIsT = true;
      }
    } else if (event.type === 'text') {
      if (inV && cell) {
        cell.vText = (cell.vText ?? '') + event.text;
      } else if (inIsT && cell) {
        cell.isText = (cell.isText ?? '') + event.text;
      }
    } else if (event.type === 'close') {
      const name = localName(event.name);
      if (name === 'v') inV = false;
      else if (name === 'is') {
        inIs = false;
        inIsT = false;
      } else if (name === 't') inIsT = false;
      else if (name === 'c') flushCell();
      else if (name === 'row') flushRow();
    }
  }
  flushRow();
  return { columns: header ?? [], rows };
}

export async function parseXlsxBytes(
  bytes: Uint8Array,
  decompressionBudget: DecompressionBudget,
  rowBudget: RowBudget | undefined,
): Promise<XlsxTable[]> {
  const entries = readZipEntries(bytes);
  const byName = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (!entry.directory) byName.set(entry.name, entry);
  }
  const workbookEntry = byName.get(WORKBOOK_PATH);
  if (!workbookEntry) {
    throw new ImportError('VALIDATION_ERROR', 'File is a ZIP archive but not a valid .xlsx workbook');
  }
  const relsEntry = byName.get(RELS_PATH);
  if (!relsEntry) {
    throw new ImportError('VALIDATION_ERROR', 'Workbook is missing its relationship part');
  }
  const workbookText = await readPartText(bytes, workbookEntry, decompressionBudget);
  const relsText = await readPartText(bytes, relsEntry, decompressionBudget);
  const sheets = parseWorkbook(workbookText);
  const relTargets = parseWorkbookRels(relsText);
  const sharedEntry = byName.get(SHARED_STRINGS_PATH);
  const sharedStrings = await parseSharedStrings(bytes, sharedEntry, decompressionBudget);

  const tables: XlsxTable[] = [];
  const usedKeys = new Set<string>();
  for (const sheet of sheets) {
    const target = relTargets.get(sheet.rid);
    if (target === undefined) {
      throw new ImportError('VALIDATION_ERROR', `Workbook sheet "${sheet.name}" has no worksheet part`);
    }
    const sheetEntry = resolvePartPath(target, byName);
    const sheetText = await readPartText(bytes, sheetEntry, decompressionBudget);
    const parsed = parseWorksheet(sheetText, sharedStrings, rowBudget);
    let key = sheet.name;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${sheet.name}#${suffix}`;
      suffix += 1;
    }
    usedKeys.add(key);
    tables.push({ key, columns: parsed.columns, rows: parsed.rows });
  }
  return tables;
}
