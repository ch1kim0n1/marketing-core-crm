import type { MappingField, MappingIr, TransformName } from '@bc/contracts';

import { compileJsonSchema, firstJsonSchemaError, MAPPING_IR_SCHEMA } from './schema.ts';

export type MappingIrValidation =
  | { ok: true; ir: MappingIr }
  | { ok: false; errors: Array<{ path: string; reason: string }> };

const ARG_LESS_TRANSFORMS: ReadonlySet<TransformName> = new Set([
  'identity',
  'trim',
  'trim_lower',
  'parse_iso_date',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Transform args rules from import-ports.ts. The JSON Schema only checks that
// args is an object; these rules pin the per-transform shape.
export function transformArgsErrors(field: MappingField, index: number): Array<{ path: string; reason: string }> {
  const args = field.args;
  const base = `fields[${index}].args`;
  const errors: Array<{ path: string; reason: string }> = [];
  const transform = field.transform as TransformName;

  if (ARG_LESS_TRANSFORMS.has(transform)) {
    if (args !== undefined && (!isPlainObject(args) || Object.keys(args).length > 0)) {
      errors.push({ path: base, reason: `${transform} takes no args` });
    }
    return errors;
  }
  if (args === undefined || !isPlainObject(args)) {
    errors.push({ path: base, reason: `${transform} requires an args object` });
    return errors;
  }

  switch (transform) {
    case 'parse_decimal_minor_units': {
      const currencyField = args.currency_field;
      if (typeof currencyField !== 'string' || currencyField.length === 0) {
        errors.push({ path: `${base}.currency_field`, reason: 'required non-empty source column name' });
      }
      break;
    }
    case 'map_enum': {
      const values = args.values;
      if (!isPlainObject(values) || Object.keys(values).length === 0) {
        errors.push({ path: `${base}.values`, reason: 'required non-empty object of string to string' });
      } else {
        for (const [key, value] of Object.entries(values)) {
          if (key.length === 0 || typeof value !== 'string') {
            errors.push({ path: `${base}.values`, reason: 'values must map non-empty strings to strings' });
            break;
          }
        }
      }
      if (args.default !== undefined && typeof args.default !== 'string') {
        errors.push({ path: `${base}.default`, reason: 'default must be a string' });
      }
      break;
    }
    case 'concat': {
      const sources = args.sources;
      if (
        !Array.isArray(sources) ||
        sources.length < 2 ||
        sources.length > 10 ||
        sources.some((s) => typeof s !== 'string' || s.length === 0)
      ) {
        errors.push({ path: `${base}.sources`, reason: 'required array of 2 to 10 non-empty source column names' });
      }
      if (args.separator !== undefined && (typeof args.separator !== 'string' || args.separator.length > 10)) {
        errors.push({ path: `${base}.separator`, reason: 'separator must be a string of at most 10 characters' });
      }
      break;
    }
    case 'constant': {
      const value = args.value;
      const valid =
        typeof value === 'string'
          ? value.length <= 1000
          : typeof value === 'number'
            ? Number.isFinite(value)
            : typeof value === 'boolean';
      if (!('value' in args) || !valid) {
        errors.push({ path: `${base}.value`, reason: 'required string (max 1000 chars), finite number or boolean' });
      }
      break;
    }
    default:
      break;
  }
  return errors;
}

export function validateMappingIr(input: unknown): MappingIrValidation {
  const validate = compileJsonSchema(MAPPING_IR_SCHEMA);
  const errors: Array<{ path: string; reason: string }> = [];

  if (!validate(input)) {
    errors.push(...firstJsonSchemaError(validate));
    return { ok: false, errors };
  }

  const ir = input as MappingIr;
  ir.fields.forEach((field, index) => {
    errors.push(...transformArgsErrors(field, index));
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, ir };
}
