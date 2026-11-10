import type { AppliedRow, CompiledPlan } from '@bc/contracts';

import type { SourceRow } from '../types.ts';

import { compileJsonSchema, firstJsonSchemaError } from './schema.ts';
import type { CompiledPlanWithSchema } from './compile.ts';
import {
  isFormulaLike,
  mapEnumValue,
  parseDecimalMinorUnits,
  parseIsoDate,
  type TransformErrorCode,
} from './transforms.ts';

const REMEDIATION: Record<string, string> = {
  INVALID_DECIMAL: 'Enter an amount like 1234.56 with no thousands separators.',
  INVALID_DATE: 'Enter a date as YYYY-MM-DD.',
  INVALID_CURRENCY: 'Enter a 3-letter ISO currency code such as USD.',
  SCHEMA_VIOLATION: 'The value does not match what this field allows.',
};

function remediationFor(code: string, field: string, detail?: string): string {
  if (code === 'SCHEMA_VIOLATION' && detail) return `Fix ${field}: ${detail}`;
  return REMEDIATION[code] ?? 'Fix this value and try again.';
}

interface CellRead {
  value: string | null;
  formulaLike: boolean;
}

function readCell(row: SourceRow, column: string): CellRead {
  const raw = row.values[column];
  const value = raw === undefined ? null : raw;
  return { value, formulaLike: value !== null && isFormulaLike(value) };
}

export function applyPlan(plan: CompiledPlan, row: SourceRow): AppliedRow {
  const warnings: string[] = [];
  const errors: AppliedRow['errors'] = [];
  const data: Record<string, unknown> = {};
  const relations: AppliedRow['relations'] = [];

  const noteCell = (cell: CellRead): void => {
    if (cell.formulaLike) warnings.push('FORMULA_LIKE_VALUE');
  };

  const pushError = (code: TransformErrorCode | 'SCHEMA_VIOLATION', field: string, detail?: string): void => {
    errors.push({ error_code: code, field, remediation: remediationFor(code, field, detail) });
  };

  for (const field of plan.fields) {
    const args = field.args ?? {};
    const transform = field.transform;

    if (transform === 'constant') {
      data[field.target] = (args as { value: string | number | boolean }).value;
      continue;
    }

    const primary = readCell(row, field.source);
    noteCell(primary);

    // concat reads its own column list; every cell counts for warnings.
    let concatCells: CellRead[] | null = null;
    if (transform === 'concat') {
      const sources = (args as { sources?: unknown }).sources;
      if (Array.isArray(sources)) {
        concatCells = sources
          .filter((s): s is string => typeof s === 'string')
          .map((s) => readCell(row, s));
        for (const cell of concatCells) noteCell(cell);
      }
    }

    // parse_decimal_minor_units reads a second currency column.
    let currencyCell: CellRead | null = null;
    if (transform === 'parse_decimal_minor_units') {
      const currencyField = (args as { currency_field?: unknown }).currency_field;
      if (typeof currencyField === 'string') {
        currencyCell = readCell(row, currencyField);
        noteCell(currencyCell);
      }
    }

    const isEmpty = (cell: CellRead | null): boolean =>
      cell === null || cell.value === null || cell.value === '';

    if (transform === 'concat') {
      const cells = concatCells ?? [primary];
      if (cells.every(isEmpty)) continue;
      const separator = typeof (args as { separator?: unknown }).separator === 'string'
        ? ((args as { separator: string }).separator)
        : '';
      data[field.target] = cells.map((c) => c.value ?? '').join(separator);
      continue;
    }

    if (isEmpty(primary)) continue;
    const raw = primary.value as string;

    switch (transform) {
      case 'identity':
        data[field.target] = raw;
        break;
      case 'trim':
        data[field.target] = raw.trim();
        break;
      case 'trim_lower':
        data[field.target] = raw.trim().toLowerCase();
        break;
      case 'parse_iso_date': {
        const result = parseIsoDate(raw);
        if (result.ok) data[field.target] = result.value;
        else pushError(result.code, field.target);
        break;
      }
      case 'parse_decimal_minor_units': {
        const currencyRaw = currencyCell?.value;
        if (currencyRaw === null || currencyRaw === undefined || currencyRaw.trim() === '') {
          pushError('INVALID_CURRENCY', field.target);
          break;
        }
        const result = parseDecimalMinorUnits(raw, currencyRaw);
        if (result.ok) data[field.target] = result.value;
        else pushError(result.code, field.target);
        break;
      }
      case 'map_enum': {
        const enumArgs = args as { values?: Record<string, string>; default?: string };
        const values = enumArgs.values ?? {};
        const result = mapEnumValue(raw, values, enumArgs.default);
        if (result.ok) data[field.target] = result.value;
        else pushError('SCHEMA_VIOLATION', field.target, 'value is not one of the allowed options');
        break;
      }
      default:
        break;
    }
  }

  for (const rel of plan.relationships) {
    const cell = readCell(row, rel.source_field);
    noteCell(cell);
    if (cell.value !== null && cell.value !== '') {
      relations.push({
        relation_type: rel.relation_type,
        target_type: rel.target_type,
        lookup_field: rel.lookup_field,
        lookup_value: cell.value,
        on_missing: rel.on_missing,
      });
    }
  }

  let key: string[] | null = null;
  if (plan.key.length > 0) {
    const parts: string[] = [];
    let complete = true;
    for (const keyField of plan.key) {
      const value = data[keyField];
      if (value === null || value === undefined || value === '') {
        complete = false;
        break;
      }
      parts.push(String(value));
    }
    if (complete) key = parts;
  }

  const schema = (plan as CompiledPlanWithSchema).target_schema_json;
  if (schema && typeof schema === 'object') {
    const validate = compileJsonSchema(schema);
    if (!validate(data)) {
      const seen = new Set<string>();
      for (const error of firstJsonSchemaError(validate)) {
        const field = schemaErrorField(error.path, error.reason);
        const dedupeKey = `${error.path}|${field}|${error.reason}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        pushError('SCHEMA_VIOLATION', field, error.reason);
      }
    }
  }

  return { data, key, relations, errors, warnings };
}

function schemaErrorField(path: string, reason: string): string {
  if (path === '/') return 'data';
  const segments = path.split('/').filter((s) => s.length > 0);
  const last = segments[segments.length - 1];
  if (last === undefined) return 'data';
  if (reason.startsWith('must have required property')) {
    const match = /must have required property '([^']+)'/.exec(reason);
    if (match) return match[1] ?? 'data';
  }
  return last;
}
