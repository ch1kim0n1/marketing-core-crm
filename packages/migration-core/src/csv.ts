import { ImportError, consumeRow, type RowBudget, type SourceRow } from './types.ts';

export interface CsvTable {
  columns: string[];
  rows: SourceRow[];
}

export function parseCsvText(text: string, budget?: RowBudget): CsvTable {
  const n = text.length;
  let pos = 0;

  function readRecord(): { fields: string[] } | 'blank' | null {
    if (pos >= n) return null;
    if (text[pos] === '\r' || text[pos] === '\n') {
      if (text[pos] === '\r') {
        pos += 1;
        if (pos < n && text[pos] === '\n') pos += 1;
      } else {
        pos += 1;
      }
      return 'blank';
    }
    const fields: string[] = [];
    for (;;) {
      let field: string;
      if (text[pos] === '"') {
        pos += 1;
        let out = '';
        let closed = false;
        while (pos < n) {
          const c = text[pos];
          if (c === '"') {
            if (text[pos + 1] === '"') {
              out += '"';
              pos += 2;
            } else {
              pos += 1;
              closed = true;
              break;
            }
          } else {
            out += c;
            pos += 1;
          }
        }
        if (!closed) {
          throw new ImportError('VALIDATION_ERROR', 'Unterminated quoted field in CSV');
        }
        const next = text[pos];
        if (next !== undefined && next !== ',' && next !== '\r' && next !== '\n') {
          throw new ImportError('VALIDATION_ERROR', 'Unexpected character after closing quote in CSV');
        }
        field = out;
      } else {
        const start = pos;
        let sawQuote = false;
        while (pos < n) {
          const c = text[pos];
          if (c === ',') {
            if (sawQuote && text[pos + 1] === '"') {
              pos += 1;
              continue;
            }
            break;
          }
          if (c === '\r' || c === '\n') break;
          if (c === '"') sawQuote = true;
          pos += 1;
        }
        field = text.slice(start, pos);
      }
      fields.push(field);
      if (pos >= n) break;
      const c = text[pos];
      if (c === ',') {
        pos += 1;
        continue;
      }
      if (c === '\r') {
        pos += 1;
        if (pos < n && text[pos] === '\n') pos += 1;
        break;
      }
      if (c === '\n') {
        pos += 1;
        break;
      }
    }
    return { fields };
  }

  let header: string[] | null = null;
  const rows: SourceRow[] = [];
  let rowNumber = 0;
  for (;;) {
    const record = readRecord();
    if (record === null) break;
    if (record === 'blank') continue;
    if (header === null) {
      header = record.fields;
      continue;
    }
    const { fields } = record;
    if (fields.length > header.length) {
      throw new ImportError(
        'VALIDATION_ERROR',
        `CSV row ${rowNumber + 1} has ${fields.length} fields but the header has ${header.length}`,
      );
    }
    const values: Record<string, string | null> = {};
    for (let i = 0; i < header.length; i += 1) {
      const name = header[i];
      if (name === undefined) continue;
      const raw = fields[i];
      values[name] = raw === undefined || raw === '' ? null : raw;
    }
    rowNumber += 1;
    consumeRow(budget);
    rows.push({ row_number: rowNumber, values });
  }
  return { columns: header ?? [], rows };
}
