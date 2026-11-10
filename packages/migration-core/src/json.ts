import { ImportError, consumeRow, type RowBudget, type SourceRow } from './types.ts';

export interface JsonTable {
  columns: string[];
  rows: SourceRow[];
}

const WS = new Set([' ', '\t', '\n', '\r']);

function skipWs(text: string, pos: { i: number }): void {
  while (pos.i < text.length && WS.has(text[pos.i] ?? '')) pos.i += 1;
}

function flattenInto(
  value: Record<string, unknown>,
  prefix: string,
  out: Record<string, string | null>,
): void {
  for (const [key, item] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (item === null || item === undefined) continue;
    if (Array.isArray(item)) {
      out[path] = JSON.stringify(item);
    } else if (typeof item === 'object') {
      flattenInto(item as Record<string, unknown>, path, out);
    } else if (typeof item === 'string') {
      out[path] = item;
    } else if (typeof item === 'number' || typeof item === 'boolean') {
      out[path] = String(item);
    }
  }
}

export function parseJsonText(text: string, maxNestingDepth: number, budget?: RowBudget): JsonTable {
  const n = text.length;
  const pos = { i: 0 };
  skipWs(text, pos);
  if (pos.i >= n) {
    throw new ImportError('INVALID_JSON', 'JSON document is empty');
  }
  if (text[pos.i] !== '[') {
    if (text[pos.i] === '{') {
      throw new ImportError('VALIDATION_ERROR', 'Top-level JSON value must be an array of objects');
    }
    throw new ImportError('INVALID_JSON', 'Top-level JSON value must be an array');
  }
  pos.i += 1;

  const rows: SourceRow[] = [];
  const columnSet = new Set<string>();
  const columnOrder: string[] = [];
  let maxDepth = 1;
  let rowNumber = 0;
  let needComma = false;

  for (;;) {
    skipWs(text, pos);
    if (pos.i >= n) {
      throw new ImportError('INVALID_JSON', 'Unterminated JSON array');
    }
    if (text[pos.i] === ']') {
      pos.i += 1;
      break;
    }
    if (needComma) {
      if (text[pos.i] !== ',') {
        throw new ImportError('INVALID_JSON', `Expected ',' or ']' at row ${rowNumber + 1}`);
      }
      pos.i += 1;
      skipWs(text, pos);
      if (pos.i < n && text[pos.i] === ']') {
        throw new ImportError('INVALID_JSON', 'Trailing comma in JSON array');
      }
    }
    if (pos.i >= n) {
      throw new ImportError('INVALID_JSON', 'Unterminated JSON array');
    }
    if (text[pos.i] !== '{') {
      throw new ImportError('VALIDATION_ERROR', 'JSON array elements must be objects');
    }
    const start = pos.i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    while (pos.i < n) {
      const c = text[pos.i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        pos.i += 1;
        continue;
      }
      if (c === '"') {
        inString = true;
        pos.i += 1;
        continue;
      }
      if (c === '{' || c === '[') {
        depth += 1;
        if (1 + depth > maxDepth) maxDepth = 1 + depth;
        if (maxDepth > maxNestingDepth) {
          throw new ImportError(
            'NESTING_LIMIT_EXCEEDED',
            `JSON nesting exceeds the limit of ${maxNestingDepth} levels`,
          );
        }
        pos.i += 1;
        continue;
      }
      if (c === '}' || c === ']') {
        depth -= 1;
        pos.i += 1;
        if (depth === 0) {
          end = pos.i;
          break;
        }
        if (depth < 0) {
          throw new ImportError('INVALID_JSON', `Mismatched bracket at row ${rowNumber + 1}`);
        }
        continue;
      }
      pos.i += 1;
    }
    if (end < 0) {
      throw new ImportError('INVALID_JSON', `Unterminated JSON object at row ${rowNumber + 1}`);
    }
    const raw = text.slice(start, end);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new ImportError('INVALID_JSON', `Malformed JSON object at row ${rowNumber + 1}`);
    }
    const values: Record<string, string | null> = {};
    flattenInto(parsed, '', values);
    for (const key of Object.keys(values)) {
      if (!columnSet.has(key)) {
        columnSet.add(key);
        columnOrder.push(key);
      }
    }
    rowNumber += 1;
    consumeRow(budget);
    rows.push({ row_number: rowNumber, values });
    needComma = true;
  }

  skipWs(text, pos);
  if (pos.i < n) {
    throw new ImportError('INVALID_JSON', 'Unexpected content after the top-level JSON array');
  }
  return { columns: columnOrder, rows };
}
